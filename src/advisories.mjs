// Dependency advisories: package-lock.json against OSV. Only package names and versions are sent.
// Shared with the coding-agent plugin, so both read the same input the same way: keep ESLint and
// engine.mjs out of this file.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const OTHER = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json'];
const ONLY = 'only package-lock.json with lockfileVersion 2 or 3 (npm 7+) is read';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function readLock(dir, file) {
  const path = join(dir, file);
  if (!existsSync(path)) {
    const other = OTHER.find((f) => existsSync(join(dir, f)));
    throw new Error(other ? `${other} is not supported; ${ONLY}` : `no package-lock.json in ${dir}; ${ONLY}`);
  }
  let lock;
  try { lock = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { throw new Error(`package-lock.json is not valid JSON: ${e.message}`); }
  if (!isObject(lock)) throw new Error('malformed package-lock.json: not an object');
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) throw new Error(`lockfileVersion ${lock.lockfileVersion} is not supported; ${ONLY}`);
  if (!isObject(lock.packages)) throw new Error('malformed package-lock.json: "packages" is missing or not an object');
  return lock.packages;
}

// The lockfile keys that the root and each workspace resolve their own dependencies to.
function directKeys(packages) {
  const direct = new Set();
  for (const [from, entry] of Object.entries(packages)) {
    if (from.includes('node_modules/')) continue;
    const declared = { ...entry.dependencies, ...entry.devDependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
    for (const name of Object.keys(declared)) {
      // Node resolution: the importer's node_modules first, then each parent's.
      const parts = from ? from.split('/') : [];
      for (let i = parts.length; i >= 0; i--) {
        const key = [...parts.slice(0, i), 'node_modules', name].join('/');
        if (Object.hasOwn(packages, key)) { direct.add(key); break; }
      }
    }
  }
  return direct;
}

export function readLockfile(dir, file = 'package-lock.json') {
  const packages = readLock(dir, file);
  for (const [key, entry] of Object.entries(packages)) {
    if (!isObject(entry) || ['version', 'name', 'resolved'].some((f) => entry[f] !== undefined && typeof entry[f] !== 'string')) {
      throw new Error(`malformed package-lock.json: bad entry "${key}"`);
    }
  }
  const direct = directKeys(packages);
  const skipped = { workspace: 0, git: 0, file: 0, noVersion: 0 };
  const found = new Map();
  for (const [key, entry] of Object.entries(packages)) {
    const at = key.lastIndexOf('node_modules/');
    if (entry.link) skipped.workspace++;
    if (entry.link || at < 0) continue; // the root and workspace sources are your own code
    if (/^(git|github:)/.test(entry.resolved ?? '')) { skipped.git++; continue; }
    if (entry.resolved?.startsWith('file:')) { skipped.file++; continue; }
    if (!entry.version) { skipped.noVersion++; continue; }
    const name = entry.name ?? key.slice(at + 'node_modules/'.length);
    const id = `${name}@${entry.version}`;
    found.set(id, { name, version: entry.version, direct: direct.has(key) || found.get(id)?.direct === true });
  }
  return { packages: [...found.values()].sort((a, b) => order(a.name, b.name) || order(a.version, b.version)), skipped };
}

// Semver precedence: build metadata ignored, a prerelease sorts before its release.
function compareVersions(a, b) {
  const split = (v) => {
    const [, core, pre] = /^([^-+]*)(?:-([^+]*))?/.exec(v);
    return [core.split('.').map(Number), pre?.split('.')];
  };
  const [ac, ap] = split(a), [bc, bp] = split(b);
  for (let i = 0; i < 3; i++) if ((ac[i] || 0) !== (bc[i] || 0)) return (ac[i] || 0) - (bc[i] || 0);
  if (!ap || !bp) return (ap ? -1 : 0) + (bp ? 1 : 0);
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const x = ap[i], y = bp[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return x - y;
    return nx !== ny ? (nx ? -1 : 1) : order(x, y);
  }
  return 0;
}

// The "fixed" event that closes the affected range this version is in; null when there is none.
function fixedIn(vuln, name, version) {
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== 'npm' || a.package.name !== name) continue;
    for (const range of a.ranges ?? []) {
      if (range.type !== 'SEMVER' && range.type !== 'ECOSYSTEM') continue;
      let inside = false;
      for (const e of range.events ?? []) {
        if (e.introduced !== undefined) inside = e.introduced === '0' || compareVersions(version, e.introduced) >= 0;
        else if (e.fixed !== undefined && inside) {
          if (compareVersions(version, e.fixed) < 0) return e.fixed;
          inside = false;
        }
      }
    }
  }
  return null;
}

// The id alone is not enough: some malware (crossenv) has only a GHSA record, marked CWE-506.
export const isMalware = (record) => !record.withdrawn && (
  [record.id, ...(record.aliases ?? [])].some((id) => String(id).startsWith('MAL-'))
  || (record.database_specific?.cwe_ids ?? []).includes('CWE-506'));

// Waits before the second and third try. Only 429, 5xx and a timeout are tried again.
const WAITS = [1000, 3000];

async function call(url, body, ms = 20_000, waits = WAITS) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(ms), ...(body && { method: 'POST', body: JSON.stringify(body) }) })
        .catch((e) => { throw Object.assign(new Error(`cannot reach OSV (${e.cause?.code ?? e.cause?.message ?? e.message})`), { again: e.name === 'TimeoutError' }); });
      if (!res.ok) throw Object.assign(new Error(`OSV answered HTTP ${res.status}`), { again: res.status === 429 || res.status >= 500 });
      return await res.json().catch((e) => { throw Object.assign(new Error('OSV sent a response that is not JSON'), { again: e.name === 'TimeoutError' }); });
    } catch (e) {
      if (!e.again || i === waits.length) throw e;
      await new Promise((done) => setTimeout(done, waits[i]));
    }
  }
}

const RANK = ['MALWARE', 'CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'];

// By default a failed detail request rejects the lookup. With `partial` (the hook), its id is still
// returned, marked `unchecked`, and a MAL- id still counts as malware. A detail request is then not
// retried: the waits would pass the hook's deadline and lose that hit.
export async function lookupAdvisories(packages, api = process.env.RINGOSEC_OSV_URL || 'https://api.osv.dev', { partial = false, detailMs = 4000 } = {}) {
  const hits = new Map(); // id -> packages it was reported for
  let pending = packages.map((p) => ({ p }));
  while (pending.length) {
    const next = [];
    for (let i = 0; i < pending.length; i += 1000) {
      const batch = pending.slice(i, i + 1000);
      const { results } = (await call(`${api}/v1/querybatch`, {
        queries: batch.map(({ p, page_token }) => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version, page_token })),
      })) ?? {};
      if (!Array.isArray(results) || results.length !== batch.length) throw new Error('OSV sent an unexpected response');
      results.forEach((r, j) => {
        for (const { id } of r.vulns ?? []) hits.set(id, (hits.get(id) ?? new Set()).add(batch[j].p));
        if (r.next_page_token) next.push({ p: batch[j].p, page_token: r.next_page_token });
      });
    }
    pending = next;
  }
  const ids = [...hits.keys()];
  const out = [];
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(ids.slice(i, i + 8).map(async (id) => {
      const details = call(`${api}/v1/vulns/${encodeURIComponent(id)}`, undefined, partial ? detailMs : undefined, partial ? [] : undefined);
      const vuln = await (partial ? details.catch(() => null) : details);
      if (vuln === null && partial) {
        for (const p of hits.get(id)) {
          out.push({ package: p.name, version: p.version, id, severity: id.startsWith('MAL-') ? 'MALWARE' : 'UNKNOWN', fixed: null, relation: p.direct ? 'direct' : 'transitive', summary: '', unchecked: true });
        }
        return;
      }
      if (vuln.withdrawn) return;
      const severity = isMalware(vuln) ? 'MALWARE' : String(vuln.database_specific?.severity ?? 'UNKNOWN').toUpperCase();
      for (const p of hits.get(id)) {
        out.push({ package: p.name, version: p.version, id, severity, fixed: fixedIn(vuln, p.name, p.version), relation: p.direct ? 'direct' : 'transitive', summary: vuln.summary ?? '' });
      }
    }));
  }
  const rank = (s) => (RANK.indexOf(s) + 1 || RANK.length);
  return out.sort((a, b) => rank(a.severity) - rank(b.severity) || order(a.package, b.package) || compareVersions(a.version, b.version) || order(a.id, b.id));
}
