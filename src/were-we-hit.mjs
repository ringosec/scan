// Every lockfile version in this repository's git history, searched for known malware or for one package version.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { LOCKS, lookupAdvisories, readLockfile } from './advisories.mjs';

const NONE = /^0+$/; // git's id for "no file here"
const BUN = ['bun.lock', 'bun.lockb']; // named, not read
const FILES = [...LOCKS, 'npm-shrinkwrap.json', ...BUN];
const lockName = (path) => FILES.find((f) => posix.basename(path) === f);
const isOurs = (path) => lockName(path) && !path.split('/').includes('node_modules');

/** "name@version" with one exact version: no range, no list. */
export const PACKAGE = /^@?[^@\s,]+@\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;

// Commits that changed a lockfile, oldest first: { path, commit, day, time, root, before: [blob], after: blob }.
// With -c, git shows a merge only for a file that differs from all its parents, so a merge that just carries a
// package over is no arrival.
function changes(git) {
  const log = git('-c', 'log.showRoot=true', 'log', '--branches', '--remotes', 'HEAD', '--topo-order', '--reverse', '--full-history', '-c', '--raw',
    '--no-abbrev', '--no-renames', '--no-color', '--no-show-signature', '--format=%x01%H|%P|%ct|%cs', '--', ...FILES.map((f) => `:(top,glob)**/${f}`));
  const out = [];
  let at;
  for (const line of log.split('\n')) {
    if (line.startsWith('\x01')) {
      const [commit, parents, time, day] = line.slice(1).split('|');
      at = { commit, root: !parents, time: Number(time), day };
    } else if (line.startsWith(':')) {
      const [info, path] = line.split('\t');
      const n = /^:+/.exec(info)[0].length, fields = info.slice(n).split(' ');
      if (!isOurs(path)) continue;
      // A symlink holds a path, not a lockfile.
      const blobs = fields.slice(n + 1, 2 * n + 2).map((id, i) => (NONE.test(id) || fields[i] === '120000' ? null : id));
      out.push({ ...at, path, before: blobs.slice(0, n), after: blobs[n] });
    }
  }
  return out.sort((a, b) => a.time - b.time); // stable: parents stay before children within one second
}

// The bytes of each blob, 50 per git process: starting git for each one is slow, and all at once would not fit in memory.
function* contents(top, list) {
  for (let i = 0; i < list.length; i += 50) {
    const part = list.slice(i, i + 50);
    const out = execFileSync('git', ['-C', top, 'cat-file', '--batch'], { input: part.map((c) => `${c.blob}\n`).join(''), stdio: 'pipe', maxBuffer: 1 << 30 });
    let at = 0;
    for (const c of part) {
      const end = out.indexOf(10, at), size = Number(out.toString('utf8', at, end).split(' ')[2]);
      // "<id> missing" in a partial clone
      if (Number.isNaN(size)) { at = end + 1; yield [c]; continue; }
      yield [c, out.subarray(end + 1, end + 1 + size)];
      at = end + size + 2;
    }
  }
}

// The packages of one lockfile version. yarn.lock does not say which packages are the project's own, so its reader
// needs every package.json too.
function packagesOf(top, tmp, { path, commit }, text) {
  if (!text) throw new Error('git does not have its contents');
  const file = lockName(path);
  if (BUN.includes(file)) throw new Error('Bun lockfiles are not read yet');
  let dir = tmp;
  if (file === 'yarn.lock') {
    dir = mkdtempSync(join(tmp, 'yarn-'));
    const folder = posix.dirname(path);
    const input = execFileSync('git', ['-C', top, 'archive', `${commit}:${folder === '.' ? '' : folder}`, '--', ':(glob)**/package.json'], { stdio: 'pipe', maxBuffer: 1 << 29 });
    execFileSync('tar', ['-xf', '-', '-C', dir], { input, stdio: 'pipe' });
  }
  writeFileSync(join(dir, file), text);
  return readLockfile(dir, { pnpm: true, file }).packages;
}

/**
 * Searches all branches, local and remote-tracking, of the repository that dir is in. With `wanted`, a list of "name@version", for those and
 * without asking OSV; otherwise for every version OSV lists as malware.
 * `hits`: { package, version, advisories, path, came, times, went, on }, where `on` names the branches that still have it.
 * `unreadable`: lockfile versions that could not be read; `unread`: advisories whose details could not be.
 * ponytail: yarn.lock still starts git once per version, for its package.json files; batch those too when that is too slow.
 */
export async function wereWeHit(dir, wanted) {
  let top;
  const git = (...args) => execFileSync('git', ['-C', top ?? dir, '-c', 'core.quotePath=false', ...args], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 30 });
  try { top = git('rev-parse', '--show-toplevel').replace(/\n$/, ''); git('rev-parse', '--verify', 'HEAD'); }
  catch { throw new Error(`git could not read the history (is ${dir} a git repository with a commit?)`); }
  const shallow = git('rev-parse', '--is-shallow-repository').trim() === 'true';
  const log = changes(git);

  const packages = new Map(); // name@version -> { name, version, n }
  const inside = new Map(); // blob -> the numbers of its packages; undefined when it could not be read
  const unreadable = [];
  const todo = new Map(); // blob -> where it was seen first
  for (const c of log) {
    // `before` is new only at the edge of a merge or a shallow clone.
    for (const blob of [...c.before, c.after]) if (blob && !todo.has(blob)) todo.set(blob, { ...c, blob });
  }
  // A clone without file contents would fetch each lockfile on its own, over a second each. Get them in one call;
  // when that fails, git still fetches one at a time, and what it cannot get is reported as not read.
  if (todo.size && git('config', '--default', '', '--get', 'remote.origin.promisor').trim() === 'true') {
    try {
      execFileSync('git', ['-C', top, '-c', 'fetch.negotiationAlgorithm=noop', 'fetch', 'origin', '--quiet', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', '--stdin'], { input: [...todo.keys()].map((b) => `${b}\n`).join(''), stdio: 'pipe' });
    } catch { /* see above */ }
  }
  const tmp = mkdtempSync(join(tmpdir(), 'ringosec-hit-'));
  try {
    for (const [c, text] of contents(top, [...todo.values()])) {
      try {
        const ids = packagesOf(top, tmp, c, text).map(({ name, version }) => {
          const id = `${name}@${version}`;
          if (!packages.has(id)) packages.set(id, { name, version, n: packages.size });
          return packages.get(id).n;
        });
        inside.set(c.blob, Uint32Array.from(ids)); // not a Set: a long history has millions of entries
      } catch (e) {
        inside.set(c.blob, undefined);
        unreadable.push({ path: c.path, commit: c.commit, day: c.day, error: e.message.split('\n')[0] });
      }
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }

  const unread = [];
  const found = new Map(); // name@version -> advisories
  if (wanted) for (const id of wanted) found.set(id, []);
  else {
    for (const a of await lookupAdvisories([...packages.values()], undefined, { unread })) {
      if (a.severity !== 'MALWARE') continue;
      const id = `${a.package}@${a.version}`;
      found.set(id, [...(found.get(id) ?? []), a]);
    }
  }

  const tips = new Map(); // path -> [[branch, blob]]
  if ([...found.keys()].some((id) => packages.has(id))) {
    const refs = (format, where) => git('for-each-ref', `--format=${format}`, where).split('\n').filter(Boolean).map((l) => l.split(' '));
    const branches = refs('%(refname:short) %(objectname)', 'refs/heads');
    // A third field is the target of origin/HEAD, which is no branch of its own.
    for (const [name, id, target] of refs('%(refname:short) %(objectname) %(symref)', 'refs/remotes')) {
      if (!target && !branches.some(([b, at]) => at === id && b === name.slice(name.indexOf('/') + 1))) branches.push([name, id]);
    }
    const head = git('rev-parse', 'HEAD').trim();
    if (!branches.some(([, id]) => id === head)) branches.push(['HEAD', head]);
    for (const [branch, id] of branches) {
      for (const line of git('ls-tree', '-r', id).split('\n')) {
        const [info, path] = line.split('\t');
        if (path && isOurs(path)) tips.set(path, [...(tips.get(path) ?? []), [branch, info.split(' ')[2]]]);
      }
    }
  }

  const hits = [];
  for (const [id, advisories] of found) {
    const p = packages.get(id);
    if (!p) continue;
    // true, false, or undefined when that lockfile could not be read
    const has = (blob) => (blob ? inside.get(blob)?.includes(p.n) : false);
    for (const path of new Set(log.map((c) => c.path))) {
      const own = log.filter((c) => c.path === path);
      const came = own.filter((c) => has(c.after) && !c.before.some((b) => has(b)));
      if (!came.length) continue;
      const went = own.filter((c) => has(c.after) === false && c.before.length && c.before.every((b) => has(b)));
      const first = came[0];
      hits.push({
        package: p.name, version: p.version, advisories, path, times: came.length,
        came: { commit: first.commit, day: first.day, orBefore: (shallow && first.root) || first.before.some((b) => has(b) === undefined) },
        went: went.length ? { commit: went.at(-1).commit, day: went.at(-1).day } : null,
        on: (tips.get(path) ?? []).filter(([, blob]) => has(blob)).map(([branch]) => branch),
      });
    }
  }
  return { hits, unread, unreadable, shallow, checked: packages.size, lockfiles: inside.size };
}
