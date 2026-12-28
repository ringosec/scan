// The packages a branch adds or moves to another version: the lockfile now against the one where the branch left its base.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { LOCKS, chooseLocks, inUse, lookupAdvisories, readLockfiles } from './advisories.mjs';

const gitIn = (dir) => (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 29 });

const hasCommit = (dir, name) => {
  try { gitIn(dir)('rev-parse', '--verify', '-q', '--end-of-options', `${name}^{commit}`); return true; }
  catch (e) {
    if (e.status === 1) return false;
    throw new Error(`git could not read this folder: ${(e.stderr || e.message).trim().split('\n')[0]}`);
  }
};
/** Throws the reason when dir is in no git repository, or in one without a commit. */
export function needsCommit(dir) {
  if (!hasCommit(dir, 'HEAD')) throw new Error('there is no commit yet, so there is no branch to compare');
}

/** The commit the branch left base at. */
export function branchStart(dir, base) {
  const git = gitIn(dir);
  const inCi = 'In GitHub Actions, set `fetch-depth: 0` on actions/checkout';
  needsCommit(dir);
  if (!hasCommit(dir, base)) throw new Error(`git does not know "${base}"; check the name, or run \`git fetch\`${process.env.GITHUB_ACTIONS ? `. ${inCi}` : ''}`);
  try { return git('merge-base', '--end-of-options', base, 'HEAD').trim(); }
  catch { throw new Error(`git found no common commit for "${base}" and HEAD${git('rev-parse', '--is-shallow-repository').trim() === 'true' ? `. ${inCi}` : ''}`); }
}

/** Folders below dir whose lockfile is not the one the branch started from. A deleted lockfile does not count. */
export function changedLockFolders(dir, base) {
  const files = gitIn(dir)('diff', '--name-only', '--relative', '--diff-filter=d', '-z', branchStart(dir, base), '--', ...LOCKS.map((f) => `*/${f}`));
  return new Set(files.split('\0').filter(Boolean).map((f) => dirname(f)));
}

// The one folder this folder's lockfiles were moved from since the branch started; undefined when they are new, or a copy.
function movedFrom(top, prefix, start) {
  const out = gitIn(top)('diff', '-M', '--diff-filter=R', '--name-status', '-z', start, '--', ...LOCKS.map((f) => `:(glob)**/${f}`)).split('\0');
  const from = new Set();
  for (let i = 0; i + 2 < out.length; i += 3) {
    const [old, now] = [out[i + 1], out[i + 2]];
    if (LOCKS.some((f) => now === prefix + f && basename(old) === f)) from.add(dirname(old));
  }
  return from.size === 1 ? [...from][0] : undefined;
}

// The base's package-lock.json in the form the reader knows. Only here is lockfileVersion 1 read, so that a branch that
// upgrades it can be compared: it keeps an alias, a git or file address and a URL in "version".
function upgraded(lock) {
  if (lock?.lockfileVersion !== 1) return lock;
  const root = {}, packages = { '': { dependencies: root } };
  const add = (from, dependencies) => {
    for (const [name, entry] of Object.entries(dependencies ?? {})) {
      const key = `${from}node_modules/${name}`, version = String(entry.version);
      const alias = /^npm:(.+)@([^@]+)$/.exec(version);
      if (alias) packages[key] = { name: alias[1], version: alias[2] };
      else packages[key] = /^(git|file:|https?:)/.test(version) ? { version, resolved: version } : { version, resolved: entry.resolved };
      if (!from && /^https?:/.test(version)) root[name] = version;
      add(`${key}/`, entry.dependencies);
    }
  };
  add('', lock.dependencies);
  return { lockfileVersion: 3, packages };
}

// The text of the base's lockfile; for an npm lockfile that is not JSON, of the newest one before it that is.
function baseText(git, start, path, other) {
  const at = (commit) => git('show', `${commit}:${path}`);
  const text = at(start);
  if (!/^(package-lock|npm-shrinkwrap)\.json$/.test(basename(path))) return text;
  const parsed = (t) => { try { return JSON.stringify(upgraded(JSON.parse(t.replace(/^\uFEFF/, '')))); } catch (e) { if (e instanceof SyntaxError) return; throw e; } };
  const now = parsed(text);
  if (now !== undefined) return now;
  for (const commit of git('log', '--first-parent', '--diff-filter=d', '--format=%H', start, '--', `:(literal)${path}`).split('\n').filter(Boolean)) {
    const then = parsed(at(commit));
    if (then !== undefined) { other.lastGood = commit.slice(0, 7); return then; }
  }
  return text; // the reader says what is wrong with it
}

function lockedAt(dir, base, now, other) {
  let git = gitIn(dir), at = './';
  const start = branchStart(dir, base);
  let tree = start, there = inUse(LOCKS.filter((f) => git('ls-tree', '--name-only', start, '--', f).trim()));
  const tmp = mkdtempSync(join(tmpdir(), 'ringosec-base-'));
  try {
    if (!there.length) {
      const [top, prefix] = ['--show-toplevel', '--show-prefix'].map((flag) => git('rev-parse', flag).replace(/\n$/, ''));
      const folder = movedFrom(top, prefix, start);
      if (folder === undefined) return []; // the branch adds the lockfile, so every package is new
      dir = top; git = gitIn(top); other.movedFrom = folder;
      at = folder === '.' ? '' : `${folder}/`; tree = `${start}:${at}`;
      there = inUse(LOCKS.filter((f) => git('ls-tree', '--name-only', tree, '--', f).trim()));
    }
    for (const f of there) writeFileSync(join(tmp, f), baseText(git, start, `${at}${f}`, other));
    if (there.includes('yarn.lock')) {
      // yarn.lock does not say which packages are the project's own, so the reader needs every package.json too.
      const input = execFileSync('git', ['-C', dir, 'archive', tree, '--', ':(glob)**/package.json'], { stdio: 'pipe', maxBuffer: 1 << 29 });
      execFileSync('tar', ['-xf', '-', '-C', tmp], { input, stdio: 'pipe' });
    }
    const same = there.filter((f) => now.includes(f)); // a move to another package manager has none
    return readLockfiles(tmp, same.length ? same : there, undefined, other).packages;
  } catch (e) {
    throw new Error(`could not read the lockfile at "${base}": ${e.message.split('\n')[0]}`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// Days since this version was published; null when the public registry does not have it. Tries again after 429, 5xx and
// a failed connection, as advisories.mjs does.
async function age({ name, version }, registry, waits = [1000, 3000]) {
  for (let i = 0; ; i++) {
    let again = true;
    try {
      const res = await fetch(`${registry}/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(30_000) });
      again = res.status === 429 || res.status >= 500;
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`status ${res.status}`);
      const at = Date.parse((await res.json()).time?.[version]);
      return Number.isNaN(at) ? null : Math.floor((Date.now() - at) / 86_400_000);
    } catch (e) {
      if (!again || e.name === 'TimeoutError' || i === waits.length) throw e;
      await new Promise((done) => setTimeout(done, waits[i]));
    }
  }
}

/**
 * Packages whose name is not in the lockfile at the base, and those whose name was there but whose version
 * was not and has a known advisory (marked `changed`). A move to a version without one is not listed.
 * A package whose age could not be read has `ageError` instead of `days`; one with an advisory whose details
 * could not be read has `unread`.
 * A package from git, or from a URL on a host that is not a registry, has `at` (never to be printed or sent) and no age;
 * one from git has no `host` and no `version` either, and is not looked up for advisories.
 */
// The lockfiles here that cannot be read and that the branch changes; one that only moved here with its folder is the same.
function unreadChanges(dir, base, files, from) {
  if (!files.length) return [];
  const git = gitIn(dir), start = branchStart(dir, base);
  const changed = git('diff', '--name-only', '--relative', '-z', start, '--', ...files).split('\0').filter(Boolean);
  if (from === undefined) return changed;
  return changed.filter((f) => {
    try { return git('rev-parse', `${start}:${from === '.' ? '' : `${from}/`}${f}`) !== git('hash-object', '--', f); } catch { return true; /* not there before */ }
  });
}

export async function newPackages(dir, base, registry = process.env.RINGOSEC_NPM_URL || 'https://registry.npmjs.org', note = {}) {
  const { read, ignored } = chooseLocks(dir);
  // A URL on a registry is that registry's file, so its age by name is the right one.
  const own = new Set([registry, 'https://registry.npmjs.org', 'https://registry.yarnpkg.com'].map((u) => URL.canParse(u) && new URL(u).host));
  const here = { own, found: [] }, there = { own, found: [] };
  const now = readLockfiles(dir, read, undefined, here).packages; // first: it says which lockfile cannot be read
  const before = lockedAt(dir, base, read, there);
  note.movedFrom = there.movedFrom;
  note.lastGood = there.lastGood;
  note.unread = unreadChanges(dir, base, ignored.filter((f) => !LOCKS.includes(f)), there.movedFrom);
  const hosted = there.found.filter((p) => p.host); // the base's own packages too, as far as their versions go
  const names = new Set([...before, ...there.found].map((p) => p.name)), versions = new Set([...before, ...hosted].map((p) => `${p.name}@${p.version}`));
  const moved = now.filter((p) => !versions.has(`${p.name}@${p.version}`));
  // From another source than at the base, whatever the version says.
  const had = new Set(there.found.map((p) => `${p.name}\0${p.at}`)), other = new Map();
  for (const p of here.found) {
    const id = `${p.name}\0${p.version}\0${p.host}`;
    if (!had.has(`${p.name}\0${p.at}`)) other.set(id, { ...p, direct: p.direct || other.get(id)?.direct === true });
  }
  const all = [...moved, ...other.values()];
  const unread = [];
  const advisories = await lookupAdvisories([...new Map(all.filter((p) => p.version).map((p) => [`${p.name}@${p.version}`, p])).values()], undefined, { unread });
  for (const p of all) {
    p.changed = names.has(p.name);
    p.advisories = advisories.filter((a) => a.package === p.name && a.version === p.version);
    const missed = unread.filter((u) => u.package === p.name && u.version === p.version);
    if (missed.length) p.unread = missed;
  }
  const listed = all.filter((p) => p.at || !p.changed || p.advisories.length || p.unread)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const aged = listed.filter((p) => !p.at); // the registry knows nothing about the others, and is not told their names
  let down; // why, once a whole group got no answer: the rest is not asked
  for (let i = 0; i < aged.length; i += 8) {
    const group = aged.slice(i, i + 8);
    await Promise.all(group.map(async (p) => {
      if (down) p.ageError = down;
      else try { p.days = await age(p, registry); } catch (e) { p.ageError = e.cause?.code ?? e.message; }
    }));
    if (group.every((p) => p.ageError)) down = group[0].ageError;
  }
  return listed;
}
