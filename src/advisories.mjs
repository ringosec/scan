// Dependency advisories: package-lock.json or pnpm-lock.yaml against OSV. Only package names and versions are sent.
// Shared with the coding-agent plugin, so both read the same input the same way: keep ESLint and
// engine.mjs out of this file.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const OTHER = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json'];
const ONLY = 'only package-lock.json with lockfileVersion 2 or 3 (npm 7+) is read';
const EITHER = 'only package-lock.json with lockfileVersion 2 or 3 (npm 7+) and pnpm-lock.yaml with lockfileVersion 9.0 (pnpm 9+) are read';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function readLock(dir, only) {
  const path = join(dir, 'package-lock.json');
  if (!existsSync(path)) {
    const other = OTHER.find((f) => existsSync(join(dir, f)));
    throw new Error(other ? `${other} is not supported; ${only}` : `no package-lock.json in ${dir}; ${only}`);
  }
  let lock;
  try { lock = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { throw new Error(`package-lock.json is not valid JSON: ${e.message}`); }
  if (!isObject(lock)) throw new Error('malformed package-lock.json: not an object');
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) throw new Error(`lockfileVersion ${lock.lockfileVersion} is not supported; ${only}`);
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

const sorted = (found) => [...found.values()].sort((a, b) => order(a.name, b.name) || order(a.version, b.version));

// ponytail: reads the fixed layout pnpm writes, not any YAML. Anything else is an error, never a shorter list.
function readPnpm(dir) {
  const bad = (what) => new Error(`malformed pnpm-lock.yaml: ${what}`);
  const unquote = (s) => s.replace(/^'(.*)'$/, (_, inner) => inner.replaceAll("''", "'"));
  // With "packageManager" set, pnpm lists its own packages in a first document; the project is the last one.
  const lines = readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8').split(/\r?\n/);
  const doc = lines.slice(lines.lastIndexOf('---') + 1);
  const version = unquote(/^lockfileVersion: *(.*?) *$/m.exec(doc.join('\n'))?.[1] ?? '');
  if (!version) throw bad('no lockfileVersion');
  if (version !== '9.0') throw new Error(`pnpm-lock.yaml lockfileVersion ${version} is not supported; ${EITHER}`);
  if (!doc.some((l) => l.startsWith('importers:'))) throw bad('"importers" is missing');

  const direct = new Set(), links = new Set(), needed = [], entries = new Map(); // entries: package key -> its lines
  let section, group, name, entry;
  for (const line of doc) {
    if (!line.trim()) continue;
    const [, indent, key, value] = /^( *)('(?:[^']|'')+'|[^\s'].*?):(?: +(.*))?$/.exec(line) ?? [];
    if (!indent) {
      // A conflict marker or other foreign text starts at the margin.
      if (key === undefined && !/^ /.test(line)) throw bad(`unexpected line "${line.slice(0, 60)}"`);
      if (key !== undefined) section = key;
    }
    if (section === 'importers') {
      if (indent?.length === 4) group = key;
      else if (indent?.length === 6) name = unquote(key);
      else if (indent?.length === 8 && key === 'version' && /^(d|devD|optionalD)ependencies$/.test(group)) {
        const to = unquote(value).replace(/\(.*$/, '');
        // An alias has the real name in `to`; everything else has only the version or URL.
        if (to.startsWith('link:')) links.add(name);
        else { direct.add(to).add(`${name}@${to}`); needed.push([to, `${name}@${to}`]); }
      }
    } else if (section === 'packages') {
      if (indent?.length === 2) entries.set(unquote(key), entry = []);
      else if (!/^ {3}/.test(line) && indent !== '') throw bad(`unexpected line "${line.trim().slice(0, 60)}"`);
      else entry?.push(line);
    }
  }

  // A cut-off file must not read as a project with fewer packages.
  const lost = needed.find((keys) => !keys.some((k) => entries.has(k)));
  if (lost) throw bad(`"${lost[1]}" is not under "packages"`);

  const skipped = { workspace: links.size, git: 0, file: 0, noVersion: 0 };
  const found = new Map();
  for (const [key, body] of entries) {
    const [, pkg, at] = /^(@?[^@]+)@(.+)$/.exec(key) ?? [];
    if (!pkg) throw bad(`bad entry "${key}"`);
    const text = body.join('\n');
    if (at.startsWith('file:')) { skipped.file++; continue; }
    if (/^(git|github:)|^https:\/\/codeload\.github\.com\//.test(at) || /[{ ](gitHosted: true|type: git)[,}]/.test(text)) { skipped.git++; continue; }
    const version = /^\d/.test(at) ? at : unquote(/^ {4}version: *(.*)$/m.exec(text)?.[1] ?? '');
    if (!version) { skipped.noVersion++; continue; }
    const id = `${pkg}@${version}`;
    found.set(id, { name: pkg, version, direct: direct.has(key) || found.get(id)?.direct === true });
  }
  return { packages: sorted(found), skipped };
}

/** The packages in dir's package-lock.json; with `pnpm`, in its pnpm-lock.yaml when there is no package-lock.json. */
export function readLockfile(dir, { pnpm = false } = {}) {
  if (pnpm && !existsSync(join(dir, 'package-lock.json')) && existsSync(join(dir, 'pnpm-lock.yaml'))) return readPnpm(dir);
  const packages = readLock(dir, pnpm ? EITHER : ONLY);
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
  return { packages: sorted(found), skipped };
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

async function call(url, body) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000), ...(body && { method: 'POST', body: JSON.stringify(body) }) })
        .catch((e) => { throw Object.assign(new Error(`cannot reach OSV (${e.cause?.code ?? e.cause?.message ?? e.message})`), { again: e.name === 'TimeoutError' }); });
      if (!res.ok) throw Object.assign(new Error(`OSV answered HTTP ${res.status}`), { again: res.status === 429 || res.status >= 500 });
      return await res.json().catch((e) => { throw Object.assign(new Error('OSV sent a response that is not JSON'), { again: e.name === 'TimeoutError' }); });
    } catch (e) {
      if (!e.again || i === WAITS.length) throw e;
      await new Promise((done) => setTimeout(done, WAITS[i]));
    }
  }
}

const RANK = ['MALWARE', 'CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'];

export async function lookupAdvisories(packages, api = process.env.RINGOSEC_OSV_URL || 'https://api.osv.dev') {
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
      const vuln = await call(`${api}/v1/vulns/${encodeURIComponent(id)}`);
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
