// Parsed installs in, hook output out. Only malware blocks; a source that fails is a warning, never a block.
// Output carries names, versions, ids and dates only: advisory and registry text is untrusted.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { coversWorkspace, parseJson, proxyHint, readLockfile, unlocked } from '../advisories.mjs';
import { isPackageName, readSpec } from './parse.mjs';
import { exactVersion, fetchPackage, resolveVersion } from './registry.mjs';

const NEW_RELEASE_MS = 72 * 3_600_000;
const DEADLINE_MS = 8000;
const MAX_EDITED = 20;

// As in npm, a shrinkwrap wins over package-lock.json.
const lockName = (tool, dir) => (tool === 'npm' && existsSync(join(dir, 'npm-shrinkwrap.json')) ? 'npm-shrinkwrap.json' : LOCK[tool][0]);

// Inside a workspace folder without its own lockfile, the tool reads the one at the workspace root.
function lockHome(tool, dir) {
  for (let at = dir; ; at = dirname(at)) {
    const file = lockName(tool, at);
    if (existsSync(join(at, file))) {
      if (at === dir) return dir;
      const folder = relative(at, dir).split(sep).join('/');
      try {
        if (tool !== 'npm') { if (coversWorkspace(at, folder)) return at; }
        else {
          const { packages } = parseJson(readFileSync(join(at, file), 'utf8'));
          if (packages[''].workspaces && packages[folder]) return at;
        }
      } catch { /* not readable: this folder stays unchecked */ }
    }
    if (existsSync(join(at, '.git')) || dirname(at) === at) return dir;
  }
}

// Top-level overrides the lockfile does not follow yet: npm applies them to a tree it already locked, and the lockfile does not
// say which ones it has. References (`$name`) and nested overrides are left out.
function overrideSpecs(overrides, locked) {
  const versions = Object.create(null); // names come from the lockfile: `__proto__` is only a name here
  for (const [path, entry] of Object.entries(locked)) {
    const name = entry?.name ?? path.split('node_modules/').at(-1);
    if (entry?.version) (versions[name] ??= {})[entry.version] = {};
  }
  return Object.entries(overrides && typeof overrides === 'object' ? overrides : {})
    .filter(([, range]) => typeof range === 'string' && range)
    .map(([key, range]) => readSpec(`${key.replace(/(?!^)@.*$/, '')}@${range}`))
    .filter((spec) => spec && spec !== 'other' && !versions[spec.name]?.[resolveVersion({ versions: versions[spec.name] ?? {} }, spec.spec)]);
}

// The names and ranges in package.json that the lockfile does not have, in this folder and every workspace folder.
function editedSpecs({ tool, dir }) {
  const home = lockHome(tool, dir);
  if (tool !== 'npm') return [...new Set(unlocked(home, LOCK[tool][0]))].map(readSpec).filter(Boolean);
  let locked = {};
  try { locked = parseJson(readFileSync(join(home, lockName('npm', home)), 'utf8')).packages ?? {}; }
  catch { /* no readable lockfile: every name is new */ }
  const specs = new Set();
  let overrides = [];
  for (const folder of new Set(['', ...Object.keys(locked).filter((k) => !/(^|\/)node_modules\//.test(k))])) {
    let wanted;
    try { wanted = parseJson(readFileSync(join(home, folder, 'package.json'), 'utf8')); } catch { continue; }
    if (!folder) overrides = overrideSpecs(wanted?.overrides, locked); // npm reads the root's only
    // npm installs the project's own peers too, unless they are optional.
    const fields = (from) => ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((f) => Object.entries(from?.[f] ?? {})
      .filter(([name]) => f !== 'peerDependencies' || !from.peerDependenciesMeta?.[name]?.optional));
    const had = new Set(fields(locked[folder]).map(([name, range]) => `${name}@${range}`));
    for (const [name, range] of fields(wanted)) {
      const spec = `${name}@${range}`;
      if (typeof range === 'string' && !had.has(spec) && !locked[`node_modules/${name}`]?.link) specs.add(spec);
    }
  }
  return [...specs].map(readSpec).filter(Boolean).concat(overrides);
}

// The lookup may not watch the signal itself, so the deadline is enforced here.
const within = (signal, promise) => new Promise((done, fail) => {
  const abort = () => fail(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  promise.then(done, fail);
});

const idsOf = (hits) => [...new Set(hits.map((h) => h.id).filter((id) => /^[\w.-]{1,64}$/.test(id)))].sort();
const malwareLine = (label, hits) => {
  const links = idsOf(hits).map((id) => `${id}, https://osv.dev/vulnerability/${id}`).join('; ');
  return `${label} is reported as malicious${links && ` (${links})`}. Do not install it.`;
};

// lookup(packages, options) answers like lookupAdvisories() in ../advisories.mjs, and passes the options on.
const unloaded = (hits) => idsOf(hits.filter((h) => h.unchecked && h.severity !== 'MALWARE'));

// The lockfile each tool installs from, and the versions of it that can be read.
const LOCK = {
  npm: ['package-lock.json', ' with lockfileVersion 2 or 3'],
  pnpm: ['pnpm-lock.yaml', ' with lockfileVersion 9.0'],
  yarn: ['yarn.lock', ''],
};

export async function decide(parsed, { lookup, registryUrl, signal = AbortSignal.timeout(DEADLINE_MS), now = Date.now() }) {
  const block = [], warn = [];
  let unreached = false;
  const missed = (e) => { unreached ||= e?.name === 'TimeoutError' || /^(fetch failed|cannot reach)/.test(e?.message); };
  // Out of time, the malware found so far still blocks.
  const ask = (packages) => {
    const malware = new Map();
    return within(signal, Promise.resolve().then(() => lookup(packages, { partial: true, malware })))
      .catch((e) => { missed(e); return malware.size ? [...malware.values()].flat() : null; });
  };
  const document = (name, full) => fetchPackage(name, { full, signal, url: registryUrl }).catch((e) => { missed(e); throw e; });

  async function checkPackage({ name, spec, ranged, guess }) {
    if (!isPackageName(name)) return;
    const note = (text) => warn.push([name, text]);
    const exact = exactVersion(spec);
    const early = exact && ask([{ name, version: exact }]);
    let doc, failed = false;
    try { doc = await document(name); }
    catch { failed = true; }

    let version = exact ?? (doc ? resolveVersion(doc, spec) : null);
    // An update whose version cannot be told is checked at the newest release.
    if (doc && (guess || (ranged && !version))) {
      version = resolveVersion(doc);
      note(`${name}: the version this update would fetch is not known, so the newest release was checked.`);
    }
    const label = version ? `${name}@${version}` : name;
    if (failed) {
      note(`not checked: ${label} (registry did not answer)`);
      // With no version and no time left there is nothing to ask OSV.
      if (!version && signal.aborted) return;
    }
    const unresolved = Boolean(doc) && !version;
    const published = unresolved ? Object.keys(doc.versions).filter((v) => exactVersion(v) === v) : [];
    const found = await (early ?? ask(published.length ? published.map((v) => ({ name, version: v })) : [version ? { name, version } : { name }]));
    if (doc === null) {
      if (!found?.length) note(`${name} is not on the public npm registry.`);
    }
    if (!found) return note(`not checked: ${label} (OSV did not answer)`);
    const missing = unloaded(found);
    if (missing.length) note(`not fully checked: ${label} (OSV details of ${missing.join(', ')} did not load)`);
    const hits = found.filter((h) => !h.unchecked || h.severity === 'MALWARE');

    const malware = hits.filter((h) => h.severity === 'MALWARE');
    if (unresolved) {
      const bad = new Set(malware.map((h) => h.version));
      if (published.length && published.every((v) => bad.has(v))) return block.push([name, malwareLine(`${name} (every published version)`, malware)]);
      const some = malware.length ? ` It has a malware report for some versions (${idsOf(malware).join(', ')}).` : '';
      return note(`${name}: this version range is not resolved, so no version was checked.${some}`);
    }
    // Without the registry the version is unknown, so any malware record blocks (design section 4).
    if (malware.length) return block.push([name, malwareLine(label, malware)]);
    if (failed && !version) {
      if (hits.length) note(`${name} has reports for some versions (${idsOf(hits).join(', ')}).`);
      return;
    }
    if (hits.length) note(`${label} has known advisories: ${idsOf(hits).join(', ')}.`);
    if (!doc) return;
    if (doc.versions[version]?.hasInstallScript === true) note(`${label} runs an install script.`);
    if (!(now - Date.parse(doc.modified) < NEW_RELEASE_MS)) return;
    try {
      const time = Date.parse((await document(name, true))?.time?.[version]);
      if (now - time < NEW_RELEASE_MS) note(`${label} was published less than 72 hours ago (${new Date(time).toISOString()}).`);
    } catch {
      note(`not checked: the publish date of ${label} (registry did not answer)`);
    }
  }

  // A lockfile is checked for malware only.
  async function checkLock({ tool, dir, edited }) {
    const skip = (text) => warn.push(['', `not checked: ${text}`]);
    if (!(tool in LOCK)) return skip(`the ${tool} lockfile (only npm, pnpm and Yarn lockfiles are read)`);
    if (dir === null) return skip('the lockfile (the folder is not written out in the command)');
    const home = lockHome(tool, dir);
    const file = lockName(tool, home);
    let all;
    try { all = readLockfile(home, { file, fresh: edited && [] }).packages; }
    catch { return skip(`the lockfile (no readable ${file}${LOCK[tool][1]})`); }
    const packages = all.filter((p) => isPackageName(p.name) && exactVersion(p.version) === p.version);
    const invalid = all.length - packages.length;
    if (invalid) skip(`${invalid} ${file} ${invalid === 1 ? 'entry' : 'entries'} without a valid name and version`);
    if (!packages.length) return;
    const hits = await ask(packages);
    if (!hits) return skip(`${file} packages (OSV did not answer)`);
    const missing = unloaded(hits);
    if (missing.length) warn.push(['', `not fully checked: ${file} packages (OSV details of ${missing.join(', ')} did not load)`]);
    const bad = new Map();
    for (const h of hits.filter((h) => h.severity === 'MALWARE')) {
      const label = `${h.package}@${h.version}`;
      bad.set(label, [...(bad.get(label) ?? []), h]);
    }
    for (const [label, found] of bad) block.push([label, malwareLine(label, found)]);
  }

  if (parsed.unnamed) warn.push(['', 'not checked: an update without package names changes many packages at once']);
  if (parsed.variable) warn.push(['', 'not checked: a package named through a variable']);
  const edited = parsed.locks.filter((l) => l.edited && l.dir !== null).flatMap(editedSpecs);
  const named = edited.filter((e) => e !== 'other');
  if (named.length > MAX_EDITED) warn.push(['', `not checked: ${named.length - MAX_EDITED} more of the new names in package.json`]);
  if (parsed.other || named.length < edited.length) warn.push(['', 'not checked: a git, URL, tarball, folder or workspace package (no registry lookup)']);
  await Promise.all([...parsed.packages, ...named.slice(0, MAX_EDITED)].map(checkPackage).concat(parsed.locks.map(checkLock)));

  if (unreached && proxyHint()) warn.push(['~', proxyHint().slice(2)]);

  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const text = (lines) => [...new Set(lines
    .sort((a, b) => order(a[0], b[0]) || order(a[1], b[1]))
    .map(([, line]) => `Ringo Security: ${line}`))].join('\n');

  if (block.length) {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text(block) } };
  }
  if (!warn.length) return null;
  const lines = text(warn);
  return { systemMessage: lines, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: lines } };
}
