// Dependency advisories: package-lock.json, pnpm-lock.yaml or yarn.lock against OSV. Only package names and versions are sent.
// Shared with the coding-agent plugin, so both read the same input the same way: keep ESLint and
// engine.mjs out of this file.
import * as fs from 'node:fs';
import { join } from 'node:path';

const OTHER = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json'];
const ONLY = 'only package-lock.json with lockfileVersion 2 or 3 (npm 7+) is read';
const EITHER = 'only package-lock.json or npm-shrinkwrap.json with lockfileVersion 2 or 3 (npm 7+), pnpm-lock.yaml with lockfileVersion 9.0 (pnpm 9+) and yarn.lock are read';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const parseVersion = (v) => {
  const [, core, pre] = /^([^-+]*)(?:-([^+]*))?/.exec(v);
  return [core.split('.').map(Number), pre?.split('.')];
};

// Semver precedence: build metadata ignored, a prerelease sorts before its release.
export function compare(a, b) {
  const [ac, ap] = parseVersion(a), [bc, bp] = parseVersion(b);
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

function readLock(dir, file, only) {
  const path = join(dir, file);
  if (!fs.existsSync(path)) {
    const other = OTHER.find((f) => fs.existsSync(join(dir, f)));
    throw new Error(other ? `${other} is not supported; ${only}` : `no package-lock.json in ${dir}; ${only}`);
  }
  let lock;
  try { lock = readJson(path); }
  catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
  if (!isObject(lock)) throw new Error(`malformed ${file}: not an object`);
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) throw new Error(`lockfileVersion ${lock.lockfileVersion} is not supported; ${only}`);
  if (!isObject(lock.packages)) throw new Error(`malformed ${file}: "packages" is missing or not an object`);
  return lock.packages;
}

// Node resolution: the importer's node_modules first, then each parent's.
function resolveKey(packages, from, name) {
  const parts = from ? from.split('/') : [];
  for (let i = parts.length; i >= 0; i--) {
    const key = [...parts.slice(0, i), 'node_modules', name].join('/');
    if (Object.hasOwn(packages, key)) return key;
  }
}

// Fills `via`, name@version -> the direct dependencies that bring it in. `starts` holds [direct name, node], `needs` gives
// the nodes a node depends on, `idOf` its name@version. `via.as` holds only the direct ones, name@version -> the names in
// package.json, which differ from the package's own for an alias ("my-ini": "npm:ini@1.3.5").
function bringIn(via, starts, needs, idOf) {
  const from = new Map();
  via.as ??= new Map();
  for (const [name, node] of starts) {
    from.set(name, [...(from.get(name) ?? []), node]);
    const id = idOf(node);
    if (id) via.as.set(id, (via.as.get(id) ?? new Set()).add(name));
  }
  for (const [name, nodes] of from) {
    const seen = new Set(nodes);
    for (const node of seen) for (const next of needs(node)) seen.add(next); // a Set also visits what is added on the way
    for (const node of seen) {
      const id = idOf(node);
      if (id) via.set(id, (via.get(id) ?? new Set()).add(name));
    }
  }
}

const declaredIn = (entry) => ({ ...entry.dependencies, ...entry.devDependencies, ...entry.optionalDependencies, ...entry.peerDependencies });

// A reader given `other` = { own, found } puts in `found`, not with the rest, what does not come from a registry: from git,
// or asked for as a URL on a host that is not in `own`. `at` is the address as locked: compare it, never print or send it.
const urlHost = (url) => { try { return /^https?:/i.test(url) ? new URL(url).host : ''; } catch { return ''; } };
const offRegistry = (other, host) => Boolean(other && host && !other.own.has(host));

// The lockfile keys that the root and each workspace resolve their own dependencies to, each with the name declared.
function directKeys(packages) {
  const direct = [];
  for (const [from, entry] of Object.entries(packages)) {
    if (from.includes('node_modules/')) continue;
    for (const name of Object.keys(declaredIn(entry))) {
      const key = resolveKey(packages, from, name);
      if (key !== undefined) direct.push([name, key]);
    }
  }
  return direct;
}

const sorted = (found) => [...found.values()].sort((a, b) => order(a.name, b.name) || order(a.version, b.version));

// The names and ranges one package.json asks for. A name in two fields counts once, and optional peers are not installed.
function asks(pkg, peers) {
  const own = Object.entries(peers ? pkg.peerDependencies ?? {} : {}).filter(([name]) => !pkg.peerDependenciesMeta?.[name]?.optional);
  return Object.entries({ ...Object.fromEntries(own), ...pkg.devDependencies, ...pkg.dependencies, ...pkg.optionalDependencies })
    .filter(([, range]) => typeof range === 'string');
}

// What each folder's package.json asks for that pnpm-lock.yaml does not list for it. readPnpm has accepted the file already.
function freshPnpm(dir) {
  const plain = (s) => (s ?? '').replace(/^'(.*)'$/, (_, inner) => inner.replaceAll("''", "'"));
  const lines = fs.readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8').split(/\r?\n/);
  const folders = new Map(), forced = new Set();
  let section, folder, name, peers = false;
  for (const line of lines.slice(lines.lastIndexOf('---') + 1)) {
    const [, indent, key, value] = /^( *)('(?:[^']|'')+'|[^\s'].*?):(?: +(.*))?$/s.exec(line) ?? [];
    if (indent === '') section = key;
    else if (section === 'settings' && key === 'autoInstallPeers') peers = value === 'true';
    // pnpm writes the range of an override in place of the one in package.json. `a>b` is about a's own packages only.
    else if (section === 'overrides' && key && !/[^ |@]>/.test(plain(key))) forced.add(`${plain(key).replace(/(?!^)@.*$/s, '')}@${plain(value)}`);
    else if (section === 'importers' && indent?.length === 2) folders.set(plain(key), folder = new Map());
    else if (section === 'importers' && indent?.length === 6) name = plain(key);
    else if (section === 'importers' && indent?.length === 8 && key === 'specifier') folder?.set(name, plain(value));
  }
  return [...folders].flatMap(([at, had]) => {
    let pkg;
    try { pkg = readJson(join(dir, at, 'package.json')); } catch { return []; }
    // An override to "-" removes the package.
    return asks(pkg, peers).filter(([name, range]) => had.get(name) !== range && !forced.has(`${name}@${had.get(name) ?? '-'}`));
  });
}

/** The "name@range" that package.json, here and in every workspace, asks for and dir's pnpm-lock.yaml or yarn.lock does not have.
 * Without a lockfile that is every name; with one that cannot be read, none. */
export function unlocked(dir, file) {
  let fresh = [];
  try {
    if (!fs.existsSync(join(dir, file))) fresh = asks(readJson(join(dir, 'package.json')), file === 'pnpm-lock.yaml');
    else {
      readLockfile(dir, { file, fresh });
      if (file === 'pnpm-lock.yaml') fresh = freshPnpm(dir);
    }
  } catch { return []; }
  return fresh.map(([name, range]) => `${name}@${range}`);
}

// ponytail: reads the fixed layout pnpm writes, not any YAML. Anything else is an error, never a shorter list.
function readPnpm(dir, via, other) {
  const bad = (what) => new Error(`malformed pnpm-lock.yaml: ${what}`);
  const unquote = (s) => s.replace(/^'(.*)'$/, (_, inner) => inner.replaceAll("''", "'"));
  // With "packageManager" set, pnpm lists its own packages in a first document; the project is the last one.
  const lines = fs.readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8').split(/\r?\n/);
  const doc = lines.slice(lines.lastIndexOf('---') + 1);
  const version = unquote(/^lockfileVersion: *(.*?) *$/m.exec(doc.join('\n'))?.[1] ?? '');
  if (!version) throw bad('no lockfileVersion');
  if (version !== '9.0') throw new Error(`pnpm-lock.yaml lockfileVersion ${version} is not supported; ${EITHER}`);
  if (!doc.some((l) => l.startsWith('importers:'))) throw bad('"importers" is missing');

  const direct = new Set(), links = new Set(), needed = [], entries = new Map(); // entries: package key -> its lines
  const starts = [], snapshots = new Map(); // snapshots: package key -> the keys it needs
  let section, group, name, entry, needs;
  for (const line of doc) {
    if (!line.trim()) continue;
    const [, indent, key, value] = /^( *)('(?:[^']|'')+'|[^\s'].*?):(?: +(.*))?$/s.exec(line) ?? [];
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
        else { direct.add(to).add(`${name}@${to}`); needed.push([to, `${name}@${to}`]); starts.push([name, to], [name, `${name}@${to}`]); }
      }
    } else if (section === 'packages') {
      if (indent?.length === 2) entries.set(unquote(key), entry = []);
      else if (!/^ {3}/.test(line) && indent !== '') throw bad(`unexpected line "${line.trim().slice(0, 60)}"`);
      else entry?.push(line);
    } else if (section === 'snapshots') {
      // "name@version(peers):", then each dependency as "name: version", or "alias: name@version".
      if (indent?.length === 2) snapshots.set(unquote(key).replace(/\(.*$/, ''), needs = []);
      else if (indent?.length === 4) group = key;
      else if (indent?.length === 6 && /^(d|optionalD)ependencies$/.test(group) && value) {
        const to = unquote(value).replace(/\(.*$/, '');
        needs?.push(to, `${unquote(key)}@${to}`);
      }
    }
  }

  // A cut-off file must not read as a project with fewer packages.
  const lost = needed.find((keys) => !keys.some((k) => entries.has(k)));
  if (lost) throw bad(`"${lost[1]}" is not under "packages"`);
  // "snapshots" comes right after "packages", so without it the list may have been cut.
  if (entries.size && !doc.includes('snapshots:')) throw bad('"snapshots" is missing');

  const skipped = { workspace: links.size, git: 0, file: 0, noVersion: 0 };
  const found = new Map(), ids = new Map();
  for (const [key, body] of entries) {
    const [, pkg, at] = /^(@?[^@]+)@(.+)$/.exec(key) ?? [];
    if (!pkg) throw bad(`bad entry "${key}"`);
    const text = body.join('\n');
    if (at.startsWith('file:')) { skipped.file++; continue; }
    if (/^(git|github:)|^https:\/\/codeload\.github\.com\//.test(at) || /[{ ](gitHosted: true|type: git)[,}]/.test(text)) {
      skipped.git++;
      other?.found.push({ name: pkg, direct: direct.has(key), at });
      continue;
    }
    const version = /^\d/.test(at) ? at : unquote(/^ {4}version: *(.*)$/m.exec(text)?.[1] ?? '');
    if (!version) { skipped.noVersion++; continue; }
    const id = `${pkg}@${version}`, host = urlHost(at); // pnpm keys a package by URL only when it was asked for as one
    if (offRegistry(other, host)) { other.found.push({ name: pkg, version, host, direct: direct.has(key), at }); continue; }
    found.set(id, { name: pkg, version, direct: direct.has(key) || found.get(id)?.direct === true });
    ids.set(key, id);
  }
  if (via) bringIn(via, starts.filter(([, k]) => entries.has(k)), (k) => (snapshots.get(k) ?? []).filter((n) => entries.has(n)), (k) => ids.get(k));
  return { packages: sorted(found), skipped };
}

// "{a,b}" written out. What a workspace pattern may hold beyond * ? [] ** {a,b} is an error: a folder must never be left out in silence.
function spread(glob) {
  const no = () => new Error(`the workspace pattern "${glob.slice(0, 60)}" is not supported`);
  if (/[!+@?*]\(|\\|\.\.\d|\.\.[a-z]\}|\{[^,}]*\}/i.test(glob)) throw no();
  let done = [glob];
  while (done.some((g) => /\{[^{}]*\}/.test(g))) {
    done = done.flatMap((g) => {
      const [all, inner] = /\{([^{}]*)\}/.exec(g) ?? [];
      return all === undefined ? g : inner.split(',').map((x) => g.replace(all, () => x));
    });
    if (done.length > 1000) throw no();
  }
  if (done.some((g) => /[{}]/.test(g))) throw no();
  return done;
}

// One folder name against one part of a pattern. No regex for "*", so a hostile pattern cannot make it slow.
function matches(name, part) {
  if (name.startsWith('.') && !part.startsWith('.')) return false;
  const want = part.match(/\[[!^]?\]?[^\]]*\]|[^]/g);
  const one = (w, c) => w === '?' || (w.length === 1 ? w === c : new RegExp(`^[${/^\[[!^]/.test(w) ? '^' : ''}${w.slice(1, -1).replace(/^[!^]/, '').replace(/[\]^[]/g, '\\$&')}]$`).test(c));
  let n = 0, w = 0, star = -1, from = 0;
  while (n < name.length) {
    if (want[w] === '*') [star, from] = [w++, n];
    else if (w < want.length && one(want[w], name[n])) { w++; n++; }
    else if (star >= 0) [w, n] = [star + 1, ++from];
    else return false;
  }
  return want.slice(w).every((x) => x === '*');
}

// The folders under dir that one part of a workspace pattern names, inside the folder `at`. Node 20 has no fs.globSync.
function step(dir, at, part) {
  if (part !== '**' && !/[*?[]/.test(part)) return part === 'node_modules' ? [] : [join(at, part)];
  let inside;
  try { inside = fs.readdirSync(join(dir, at), { withFileTypes: true }); } catch { return []; }
  const open = inside.filter((e) => e.name !== 'node_modules');
  // As in a shell, "**" goes through no symlink and no dot folder.
  if (part === '**') return [at, ...open.filter((e) => e.isDirectory() && !e.name.startsWith('.')).flatMap((e) => step(dir, join(at, e.name), part))];
  return open.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && matches(e.name, part)).map((e) => join(at, e.name));
}

// The package.json of each workspace that `root`, the package.json in dir, names.
export function workspaceFiles(dir, root) {
  const globs = Array.isArray(root.workspaces) ? root.workspaces : root.workspaces?.packages ?? [];
  const find = (list) => list.flatMap((g) => spread(g.replace(/^!?(\.\/)?/, '').replace(/\/+$/, '')))
    .flatMap((g) => g.split('/').reduce((found, part) => [...new Set(found.flatMap((at) => step(dir, at, part)))], ['']))
    .map((at) => join(at, 'package.json')).filter((path) => fs.existsSync(join(dir, path)));
  const not = new Set(find(globs.filter((g) => g.startsWith('!'))));
  return [...new Set(find(globs.filter((g) => !g.startsWith('!'))))].filter((p) => !not.has(p));
}

/** JSON the user wrote. Some Windows editors save a byte order mark first; npm drops it too. */
export const parseJson = (text) => JSON.parse(text.replace(/^\uFEFF/, ''));
const readJson = (path) => parseJson(fs.readFileSync(path, 'utf8'));

// The package.json of the root and of each workspace.
function manifests(dir) {
  const root = readJson(join(dir, 'package.json'));
  return [root, ...workspaceFiles(dir, root).map((p) => readJson(join(dir, p)))];
}

/** Whether dir's pnpm-lock.yaml or yarn.lock covers `folder` below it too, as one of its workspaces. */
export function coversWorkspace(dir, folder) {
  if (fs.existsSync(join(dir, 'pnpm-lock.yaml'))) {
    // pnpm lists every workspace by its folder, under "importers".
    const lines = fs.readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8').split(/\r?\n/);
    const own = lines.slice(lines.indexOf('importers:') + 1);
    const end = own.findIndex((l) => /^\S/.test(l));
    return own.slice(0, end < 0 ? undefined : end).some((l) => [`  ${folder}:`, `  '${folder}':`].includes(l.replace(/ \{\}$/, '')));
  }
  return fs.existsSync(join(dir, 'yarn.lock')) && workspaceFiles(dir, readJson(join(dir, 'package.json'))).includes(join(folder, 'package.json'));
}

const GIT = /^(git|github:|ssh:)|^https:\/\/codeload\.github\.com\/|\.git(#|$)/;

// ponytail: reads the fixed layout Yarn writes (1, and 2 and later), like readPnpm.
function readYarn(dir, via, other, fresh) {
  const bad = (what) => new Error(`malformed yarn.lock: ${what}`);
  const unquote = (s) => { try { return s.startsWith('"') ? JSON.parse(s) : s; } catch { throw bad(`unexpected text ${s.slice(0, 60)}`); } };
  const text = fs.readFileSync(join(dir, 'yarn.lock'), 'utf8').replace(/\r\n/g, '\n').replace(/^\? (.+)\n:/gm, '$1:');
  const berry = /^__metadata:$/m.test(text);
  if (!berry && !/^# yarn lockfile v1$/m.test(text)) throw bad('not a file that Yarn wrote');

  const entries = [], at = new Map(); // at: "name@range" -> its entry
  let entry, section;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    if (line === '__metadata:') { entry = {}; continue; }
    const [, indent, key, value] = /^( *)("(?:[^"\\]|\\.)*"|[^\s":]+):?(?: +("(?:[^"\\]|\\.)*"|[^\s"].*))?$/.exec(line) ?? [];
    if (!line.startsWith(' ')) {
      const keys = line.endsWith(':') ? line.slice(0, -1).match(/"(?:[^"\\]|\\.)*"|[^\s,"]+/g).map(unquote).flatMap((k) => (berry ? k.split(/, */) : k)) : [];
      if (!keys.length || !keys.every((k) => /^@?[^@]+@/.test(k))) throw bad(`unexpected line "${line.slice(0, 60)}"`);
      entries.push(entry = { key: keys[0], needs: [] });
      for (const k of keys) at.set(k.replace(/::.*$/, ''), entry);
      section = undefined;
    } else if (!entry || key === undefined) throw bad(`unexpected line "${line.trim().slice(0, 60)}"`);
    else if (indent.length === 2) {
      section = key;
      if (/^(version|resolved|resolution)$/.test(key) && value) entry[key] = unquote(value);
    } else if (indent.length === 4 && /^(optionalD|d)ependencies$/.test(section) && entry.needs) entry.needs.push([unquote(key), unquote(value ?? '')]);
  }

  let mine;
  try { mine = manifests(dir); } catch (e) { throw bad(`package.json next to it cannot be read: ${e.message}`); }
  const own = entries.filter((e) => /@workspace:/.test(e.resolution));
  if (berry && !own.some((e) => e.resolution.endsWith('@workspace:.'))) throw bad('the project itself is missing');
  const names = new Set(mine.slice(1).map((m) => m.name));
  const wanted = berry ? own.flatMap((e) => e.needs)
    : mine.flatMap((m) => Object.entries({ ...m.dependencies, ...m.devDependencies, ...m.optionalDependencies }));
  const forced = new Set(Object.keys(mine[0].resolutions ?? {}).map((k) => /(?:^|\/)((?:@[^/@]+\/)?[^/@]+)(?:@[^/]*(?:\/.*)?)?$/.exec(k)?.[1]));

  // A cut-off file must not read as a project with fewer packages.
  const find = ([name, range]) => {
    const hit = at.get(`${name}@${range.replace(/::.*$/, '')}`) ?? at.get(`${name}@npm:${range}`);
    if (hit) return [hit];
    if (range.startsWith('link:') || range.startsWith('portal:') || (!berry && names.has(name))) return [];
    // "resolutions" and catalogs lock another range than the one asked for, and Yarn 1 rewrites a local path to start at the root.
    const others = forced.has(name) || /^(catalog:|file:|\.{1,2}\/)/.test(range) ? [...at].filter(([k]) => k.startsWith(`${name}@`)).map(([, e]) => e) : [];
    if (!others.length) throw bad(`"${name}@${range}" is missing`);
    return others;
  };
  for (const e of entries) if (!own.includes(e)) e.needs.forEach(find);
  // With `fresh`, what package.json asks for and no entry has is put there. Without it, that is a file that does not match.
  let started = wanted;
  if (fresh) {
    const asked = mine.flatMap((m) => asks(m));
    for (const need of asked.filter(([name]) => !names.has(name))) {
      try { find(need); } catch {
        // Yarn 2 and later repeats what each workspace asked for in its own entry.
        if (!own.some((e) => e.needs.some(([name, range]) => name === need[0] && [need[1], `npm:${need[1]}`].includes(range)))) fresh.push(need);
      }
    }
    if (!berry) started = asked.filter((need) => !fresh.includes(need));
  }
  const direct = new Set(started.flatMap(find));

  const skipped = { workspace: berry ? own.length - 1 : names.size, git: 0, file: 0, noVersion: 0 };
  const found = new Map(), ids = new Map();
  for (const e of entries) {
    if (own.includes(e)) continue;
    let [, name, from] = /^(@?[^@]+)@(.*)$/s.exec((berry ? e.resolution : e.key) ?? '') ?? [];
    if (!name || !/^\d/.test(e.version ?? '')) throw bad(`bad entry "${e.key}"`);
    if (berry) {
      // A patched package is still that package: patch:name@npm%3A1.2.3#file
      while (from.startsWith('patch:')) [, name, from] = /^(@?[^@]+)@(.*)$/s.exec(decodeURIComponent(from.slice(6).split('#')[0])) ?? ['', name, ''];
      if (!/^(npm:\d|https?:|git|ssh:|file:|link:|portal:|exec:)/.test(from)) throw bad(`bad entry "${e.key}"`);
    } else {
      name = /^npm:(@?[^@]+)/.exec(from)?.[1] ?? name;
      from = e.resolved ?? (/^(file|link):/.test(from) ? from : '');
    }
    if (/^(file|link|portal|exec):/.test(from)) { skipped.file++; continue; }
    if (GIT.test(from)) { skipped.git++; other?.found.push({ name, direct: direct.has(e), at: from }); continue; }
    // Berry resolves to a URL only what was asked for as one. Yarn 1 has a URL for everything, so its range tells.
    const host = urlHost(berry ? from : /^@?[^@]+@(https?:.*)$/i.exec(e.key)?.[1]);
    if (offRegistry(other, host)) { other.found.push({ name, version: e.version, host, direct: direct.has(e), at: from }); continue; }
    const id = `${name}@${e.version}`;
    found.set(id, { name, version: e.version, direct: direct.has(e) || found.get(id)?.direct === true });
    ids.set(e, id);
  }
  if (via) {
    // A range that could be more than one entry is not followed, and neither is a workspace: it is your own code.
    const one = (need) => { const hit = find(need); return hit.length === 1 && !own.includes(hit[0]) ? hit : []; };
    bringIn(via, wanted.flatMap((need) => one(need).map((e) => [need[0], e])), (e) => e.needs.flatMap(one), (e) => ids.get(e));
  }
  return { packages: sorted(found), skipped };
}

/** The next step for a package-lock.json that is too old to read; the caller says what to run after it. */
export const RELOCK = 'run `npm install --package-lock-only` next to package.json';

/** The lockfiles `readLockfile` can read, in the order it picks them. */
export const LOCKS = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'];

/** The lockfiles in `files` that count: as in npm, a shrinkwrap wins over the package-lock.json next to it. */
export const inUse = (files) => (files.includes('npm-shrinkwrap.json') ? files.filter((f) => f !== 'package-lock.json') : files);

/** The packages in dir's package-lock.json; with `pnpm`, in its pnpm-lock.yaml or yarn.lock when there is no package-lock.json. `file` names the one lockfile to read. A `via` Map is filled as `bringIn` says, `other` as `offRegistry` says. With a `fresh` array, a yarn.lock may miss what package.json asks for: that is put there. */
export function readLockfile(dir, { pnpm = false, file = 'package-lock.json', via, other, fresh } = {}) {
  if (file === 'pnpm-lock.yaml') return readPnpm(dir, via, other);
  if (file === 'yarn.lock') return readYarn(dir, via, other, fresh);
  const instead = pnpm && file === 'package-lock.json' && !fs.existsSync(join(dir, file));
  if (instead && fs.existsSync(join(dir, 'pnpm-lock.yaml'))) return readPnpm(dir, via, other);
  if (instead && fs.existsSync(join(dir, 'yarn.lock'))) return readYarn(dir, via, other);
  const packages = readLock(dir, file, pnpm ? EITHER : ONLY);
  for (const [key, entry] of Object.entries(packages)) {
    if (!isObject(entry) || ['version', 'name', 'resolved'].some((f) => entry[f] !== undefined && typeof entry[f] !== 'string')) {
      throw new Error(`malformed ${file}: bad entry "${key}"`);
    }
  }
  const starts = directKeys(packages);
  const direct = new Set(starts.map(([, key]) => key));
  const skipped = { workspace: 0, git: 0, file: 0, noVersion: 0 };
  const found = new Map();
  const asked = new Map(); // key -> the host that the root, a workspace or a parent package asks for it on, as a URL
  if (other) {
    for (const [from, entry] of Object.entries(packages)) {
      for (const [name, spec] of Object.entries(declaredIn(entry))) if (urlHost(spec)) asked.set(resolveKey(packages, from, name), urlHost(spec));
    }
  }
  for (const [key, entry] of Object.entries(packages)) {
    const at = key.lastIndexOf('node_modules/');
    if (entry.link) skipped.workspace++;
    if (entry.link || at < 0) continue; // the root and workspace sources are your own code
    const name = entry.name ?? key.slice(at + 'node_modules/'.length);
    if (/^(git|github:)/.test(entry.resolved ?? '')) { skipped.git++; other?.found.push({ name, direct: direct.has(key), at: entry.resolved }); continue; }
    if (entry.resolved?.startsWith('file:')) { skipped.file++; continue; }
    if (!entry.version) { skipped.noVersion++; continue; }
    // An override can lock another address than the one asked for; then it is not known to be a URL dependency.
    const host = urlHost(entry.resolved);
    if (asked.get(key) === host && offRegistry(other, host)) { other.found.push({ name, version: entry.version, host, direct: direct.has(key), at: entry.resolved }); continue; }
    const id = `${name}@${entry.version}`;
    found.set(id, { name, version: entry.version, direct: direct.has(key) || found.get(id)?.direct === true });
  }
  if (via) {
    const needs = (key) => {
      const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = packages[key];
      const peers = Object.keys(peerDependencies ?? {}).filter((n) => !peerDependenciesMeta?.[n]?.optional);
      return [...Object.keys({ ...dependencies, ...optionalDependencies }), ...peers].map((n) => resolveKey(packages, key, n)).filter((k) => k !== undefined);
    };
    const idOf = (key) => `${packages[key].name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length)}@${packages[key].version}`;
    bringIn(via, starts, needs, idOf);
  }
  return { packages: sorted(found), skipped };
}

const LOCK_OF = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock' };

/**
 * Which of dir's lockfiles to read: the one package.json's "packageManager" names, else all of them.
 * `instead` is the lockfile the project installs from when we cannot read it: then nothing else stands in for it.
 */
export function chooseLocks(dir) {
  const has = (f) => fs.existsSync(join(dir, f));
  const there = inUse(LOCKS.filter(has)), bun = ['bun.lock', 'bun.lockb'].filter(has);
  let tool;
  try { tool = /^(npm|pnpm|yarn|bun)@/.exec(readJson(join(dir, 'package.json')).packageManager)?.[1]; }
  catch { /* no readable package.json names nothing */ }
  const own = tool === 'npm' && there.includes('npm-shrinkwrap.json') ? 'npm-shrinkwrap.json' : LOCK_OF[tool];
  const named = there.includes(own);
  const read = named ? [own] : there;
  if (tool === 'bun' && bun.length) return { read: [], ignored: [], named, instead: bun[0] };
  return { read, ignored: [...there.filter((f) => !read.includes(f)), ...(named || !there.length ? [] : bun)], named };
}

/** The packages in all of `files`, dir's lockfiles, as one list. */
export function readLockfiles(dir, files = chooseLocks(dir).read, via, other) {
  if (!files.length) {
    const { instead } = chooseLocks(dir);
    if (instead) throw new Error(`${instead} is not supported; ${EITHER}`);
    return readLockfile(dir, { pnpm: true }); // throws, and says what is missing
  }
  const found = new Map(), skipped = { workspace: 0, git: 0, file: 0, noVersion: 0 };
  for (const file of files) {
    const one = readLockfile(dir, { pnpm: true, file, via, other });
    for (const k of Object.keys(skipped)) skipped[k] += one.skipped[k];
    for (const p of one.packages) {
      const id = `${p.name}@${p.version}`;
      found.set(id, { ...p, direct: p.direct || found.get(id)?.direct === true });
    }
  }
  return { packages: sorted(found), skipped };
}

// The "fixed" event that closes the affected range this version is in; null when there is none.
function fixedIn(vuln, name, version) {
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== 'npm' || a.package.name !== name) continue;
    for (const range of a.ranges ?? []) {
      if (range.type !== 'SEMVER' && range.type !== 'ECOSYSTEM') continue;
      let inside = false;
      for (const e of range.events ?? []) {
        if (e.introduced !== undefined) inside = e.introduced === '0' || compare(version, e.introduced) >= 0;
        else if (e.fixed !== undefined && inside) {
          if (compare(version, e.fixed) < 0) return e.fixed;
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

// What to add when a host cannot be reached and a proxy is set that Node does not use. Never the address: it can hold a password.
export function proxyHint(env = process.env, node = process.versions.node) {
  if (!(env.HTTPS_PROXY || env.https_proxy) || env.NODE_USE_ENV_PROXY || /--use-env-proxy/.test(env.NODE_OPTIONS ?? '')) return '';
  const [major, minor] = node.split('.').map(Number);
  const reads = major >= 24 || (major === 22 && minor >= 21);
  return `. HTTPS_PROXY is set, but Node uses it only with NODE_USE_ENV_PROXY=1${reads ? '' : ', from Node 22.21 or 24 on'}`;
}

// Waits before the second and third try. Only 429, 5xx, a timeout and a failed connection are tried again.
const WAITS = [1000, 3000];

async function call(url, body, ms = 20_000, waits = WAITS) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(ms), ...(body && { method: 'POST', body: JSON.stringify(body) }) })
        .catch((e) => { throw Object.assign(new Error(`cannot reach OSV (${e.cause?.code ?? e.cause?.message ?? e.message})${proxyHint()}`), { again: true }); });
      if (!res.ok) throw Object.assign(new Error(`OSV answered HTTP ${res.status}`), { again: res.status === 429 || res.status >= 500 });
      return await res.json().catch((e) => { throw Object.assign(new Error('OSV sent a response that is not JSON'), { again: e.name === 'TimeoutError' }); });
    } catch (e) {
      if (!e.again || i === waits.length) throw e;
      await new Promise((done) => setTimeout(done, waits[i]));
    }
  }
}

// The lowest version that is past every one of these advisories. The highest "fixed" alone is not enough: it can be inside
// a later range of another advisory.
// A later range that has no fix is not seen here; cleanFixes asks OSV about the version itself.
function fixesAll(vulns, name, version) {
  for (let at = version; ;) {
    const next = vulns.map((v) => fixedIn(v, name, at)).filter(Boolean).sort(compare).at(-1);
    if (!next) return at;
    at = next;
  }
}

const RANK = ['MALWARE', 'CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'UNKNOWN'];

// True when OSV reported this version only because its lookup ignores the "last known affected" limit:
// the version is past the limit of an open range, and in no other range. Anything unclear stays reported.
function pastKnownRange(vuln, name, version) {
  let past = false;
  for (const a of vuln.affected ?? []) {
    if (a.package?.ecosystem !== 'npm' || a.package.name !== name) continue;
    if (a.versions?.includes(version)) return false;
    const [, op, limit] = /^(<=?) *(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(a.database_specific?.last_known_affected_version_range ?? '') ?? [];
    const beyond = limit && compare(version, limit) >= (op === '<' ? 0 : 1);
    for (const range of a.ranges ?? []) {
      if (range.type !== 'SEMVER' && range.type !== 'ECOSYSTEM') continue;
      let inside = false;
      for (const e of range.events ?? []) {
        if (e.introduced !== undefined) inside ||= e.introduced === '0' || compare(version, e.introduced) >= 0;
        else if (e.fixed !== undefined) inside &&= compare(version, e.fixed) < 0;
        else if (e.last_affected !== undefined) inside &&= compare(version, e.last_affected) <= 0;
      }
      if (inside && !beyond) return false;
      past ||= inside;
    }
  }
  return past;
}

// By default a failed detail request rejects the lookup. With `partial` (the hook), its id is still
// returned, marked `unchecked`, and a MAL- id still counts as malware. A detail request is then not
// retried: the waits would pass the hook's deadline and lose that hit.
// A `malware` Map holds the malware known so far, for a caller that runs out of time: a MAL- id counts until its details
// say otherwise, so those are read first.
// With an `unread` array, an advisory whose details fail after the retries goes there with the reason, and the rest is kept;
// a MAL- id still counts as malware. The caller must then say that the check is incomplete.
// A `fixes` Map is filled with the lowest version of each `name@version` that is past all its advisories that have a fix.
export async function lookupAdvisories(packages, api = process.env.RINGOSEC_OSV_URL || 'https://api.osv.dev', { partial = false, detailMs = 4000, fixes, malware, unread } = {}) {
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
  const isMal = (id) => id.startsWith('MAL-');
  if (partial) ids.sort((a, b) => isMal(b) - isMal(a));
  const bare = (id) => [...hits.get(id)].map((p) => ({ package: p.name, version: p.version, id, severity: isMal(id) ? 'MALWARE' : 'UNKNOWN', fixed: null, relation: p.direct ? 'direct' : 'transitive', summary: '', unchecked: true }));
  if (malware) for (const id of ids.filter(isMal)) malware.set(id, bare(id));
  const out = [];
  const fixable = new Map(); // package -> its advisories that have a fix
  let down; // why, once a whole group could not be read: the rest is not asked
  const skip = (id, error) => {
    for (const { unchecked, ...hit } of bare(id)) {
      unread.push({ package: hit.package, version: hit.version, id, error });
      if (isMal(id)) out.push(hit);
    }
  };
  for (let i = 0; i < ids.length; i += 8) {
    const group = ids.slice(i, i + 8);
    if (down) { for (const id of group) skip(id, down); continue; }
    const failed = [];
    await Promise.all(group.map(async (id) => {
      const details = call(`${api}/v1/vulns/${encodeURIComponent(id)}`, undefined, partial ? detailMs : undefined, partial ? [] : undefined);
      const vuln = await (partial ? details.catch(() => null) : unread ? details.catch((e) => { failed.push(e.message); skip(id, e.message); }) : details);
      if (vuln === undefined) return;
      if (vuln === null && partial) return void out.push(...bare(id));
      malware?.delete(id);
      if (vuln.withdrawn) return;
      const severity = isMalware(vuln) ? 'MALWARE' : String(vuln.database_specific?.severity ?? 'UNKNOWN').toUpperCase();
      for (const p of hits.get(id)) {
        if (pastKnownRange(vuln, p.name, p.version)) continue;
        const fixed = fixedIn(vuln, p.name, p.version);
        if (fixed) fixable.set(p, [...(fixable.get(p) ?? []), vuln]);
        const hit = { package: p.name, version: p.version, id, severity, fixed, relation: p.direct ? 'direct' : 'transitive', summary: vuln.summary ?? '' };
        out.push(hit);
        if (severity === 'MALWARE') malware?.set(id, [...(malware.get(id) ?? []), hit]);
      }
    }));
    if (failed.length === group.length) down = failed[0];
  }
  if (fixes) for (const [p, vulns] of fixable) fixes.set(`${p.name}@${p.version}`, fixesAll(vulns, p.name, p.version));
  unread?.sort((a, b) => order(a.package, b.package) || compare(a.version, b.version) || order(a.id, b.id));
  const rank = (s) => (RANK.indexOf(s) + 1 || RANK.length);
  return out.sort((a, b) => rank(a.severity) - rank(b.severity) || order(a.package, b.package) || compare(a.version, b.version) || order(a.id, b.id));
}

/**
 * Asks OSV about the versions in `fixes` too, and moves each one up, in place, until it has no advisory with a fix.
 * Returns, for each `name@version` whose suggested version is not known to be clean, how many other advisories that
 * version has, or null when they could not be read. "Other" leaves out the ones already listed without a fix.
 * ponytail: three rounds; a package that needs more keeps its count.
 */
export async function cleanFixes(fixes, advisories, api) {
  const open = new Set(advisories.filter((a) => !a.fixed).map((a) => `${a.package}@${a.version} ${a.id}`));
  const others = new Map();
  let ask = [...fixes.keys()];
  for (let round = 1; ask.length; round++) {
    const target = (key) => ({ name: key.slice(0, key.lastIndexOf('@')), version: fixes.get(key) });
    const targets = new Map(ask.map(target).map((t) => [`${t.name}@${t.version}`, t]));
    const higher = new Map();
    let hits;
    try { hits = await lookupAdvisories([...targets.values()], api, { fixes: higher }); }
    catch {
      for (const key of ask) others.set(key, null);
      break;
    }
    ask = ask.filter((key) => {
      const { name, version } = target(key), next = higher.get(`${name}@${version}`);
      if (next && round < 3) return fixes.set(key, next);
      const n = hits.filter((a) => a.package === name && a.version === version && !open.has(`${key} ${a.id}`)).length;
      if (n) others.set(key, n);
      return false;
    });
  }
  return others;
}
