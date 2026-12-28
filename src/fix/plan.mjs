// Turns a repo's dependency advisories into the plan the weekly fix workflow runs: plan.json, its exact
// text and sha256. There are no reachability verdicts yet, so every upgrade is marked unsure.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { chooseLocks, coversWorkspace, lookupAdvisories, parseJson, readLockfile } from '../advisories.mjs';
import { patchNote, VERSION } from './body.mjs';
import { allows, lowest } from './node-range.mjs';
import { rowKey } from './past.mjs';
import { LATE, lockFolder, olderCopies, REFUSED, resolveUpgrades } from './resolve.mjs';
import { blocked, compare, headline, isMajor, select } from './select.mjs';

const LOCK = 'package-lock.json';
const MINUTES = 12; // for the whole plan: the workflow stops the job, with nothing to read, at 15
const ROUNDS = 5; // most times the places of packages that do not resolve are filled again

// The folder with the lockfile for `path`, as resolve.mjs picks it.
// Checked before the lockfile is read, so nothing from outside the repo is sent to OSV.
// `anyLock`: only the folder is wanted, so it may have a second lockfile.
export function lockDir(repo, path, { anyLock = false } = {}) {
  const top = realpathSync(repo);
  const inside = (p) => p === top || p.startsWith(top + sep);
  const dir = inside(resolve(top, path)) ? lockFolder(top, path) : null;
  const lock = dir && join(dir, LOCK);
  if (!dir || (existsSync(lock) && !inside(realpathSync(lock)))) throw new Error(`the lockfile at "${path}" is outside the repo`);
  if (existsSync(join(dir, 'npm-shrinkwrap.json'))) throw new Error(`npm-shrinkwrap.json is not supported (at "${path}")`);
  // An old package-lock.json does not count when package.json names another package manager.
  const { read, ignored, named, instead } = chooseLocks(dir);
  const other = instead ?? (!read.includes('package-lock.json') && read[0]);
  if (other) throw new Error(`the weekly fix is npm only for now, and "${path}" has a ${other}`);
  // A PR that changes only one of two lockfiles would call fixed what the other still installs.
  const all = [...read, ...ignored];
  if (!anyLock && !named && all.length > 1) throw new Error(`"${path}" has ${all.join(' and ')}, and nothing says which one you install from: delete the old one, or set "packageManager" in package.json`);
  return dir;
}

// The weekly fix is npm only: the same check `init --fix` makes, for the folder `path` of dir's repository.
export function weeklyFixReads(dir, path = '.') {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).replace(/\n$/, '');
    readLockfile(lockDir(top, path));
    return true;
  } catch {
    return false;
  }
}

// The way up from a workspace member to the top of the repository, when the lockfile there lists the member.
// ponytail: npm only, as lockDir is, and only a workspace root at the top of the repository.
export function rootAbove(dir) {
  try {
    const [top, prefix, up] = ['--show-toplevel', '--show-prefix', '--show-cdup'].map((flag) => execFileSync('git', ['rev-parse', flag], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).replace(/\n$/, ''));
    if (!up) return null;
    // pnpm and Yarn: the nearest folder above whose lockfile covers this one.
    const parts = prefix.split('/').slice(0, -1);
    for (let n = 1; n <= parts.length; n++) {
      if (coversWorkspace(resolve(dir, '../'.repeat(n)), parts.slice(-n).join('/'))) return '../'.repeat(n);
    }
    const root = lockDir(top, prefix, { anyLock: true });
    readLockfile(root);
    const member = parseJson(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages[prefix.replace(/\/$/, '')];
    return member ? up : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} input
 * @param {string} input.repo the checkout
 * @param {string} [input.path] folder with the package.json and lockfile, relative to repo
 * @param {(string | {number: number, body: string})[]} [input.closed] earlier closed, unmerged PRs, or only their bodies
 * @param {{name: string, from: string[], to: string}[]} [input.failed] upgrades that failed on this same code before
 * @param {number} [input.cap] most packages in one PR; no limit by default, only the planning time
 * @param {boolean} [input.major] one major upgrade of a direct dependency, and nothing else
 * @param {string} [input.registry] npm registry; [input.cache] npm cache; [input.osv] OSV API
 * @param {Date} [input.now] for the release age cutoff
 * @param {number} [input.minutes] most time for the plan; also RINGOSEC_PLAN_MINUTES
 * @returns {Promise<{plan: object, text: string, sha256: string, late?: string}
 *   | {nothing: string, listed: object[], warnings: object[]}>} write `text` as is: sha256 is of its bytes
 */
export async function planFix({
  repo, path = '.', closed, failed = [], cap, major = false, registry, cache, osv, now = new Date(),
  lookup = lookupAdvisories, resolveSets = resolveUpgrades, minutes = Number(process.env.RINGOSEC_PLAN_MINUTES),
}) {
  const started = Date.now();
  const limit = minutes > 0 && Number.isFinite(minutes) ? minutes : MINUTES;
  const deadline = started + limit * 60_000;
  const dir = lockDir(repo, path);
  const { packages } = readLockfile(dir);
  const advisories = await lookup(packages, osv);
  const stuck = new Map();
  const prs = (closed ?? []).map((c) => (typeof c === 'string' ? { body: c } : c));
  const bodies = prs.map((pr) => pr.body);
  // Which PR holds an upgrade back: the newest one that names it. A target can have moved onto the version it names.
  const newest = new Map(prs.toSorted((a, b) => (a.number ?? 0) - (b.number ?? 0)).flatMap((pr) => [...blocked([pr.body])].map((pair) => [pair, pr.number])));
  const movedTo = new Map();
  const named = (list) => list.map((p) => {
    if (p.reason !== 'closed') return p;
    const pair = movedTo.get(`${p.name}@${p.to}`) ?? `${p.name}@${p.to}`;
    return { ...p, heldBy: { number: newest.get(pair), pair } };
  });
  // Upgrades that failed on this same code before (past.mjs). Malware and critical ones are always tried.
  const failedKeys = new Set(failed.map(rowKey));
  const tried = new Set();
  const pick = () => {
    for (;;) {
      const picked = select({ advisories, verdicts: [], closed: bodies, cap: major ? 1 : cap, stuck, major });
      const held = [];
      for (const u of picked.upgrades) {
        if (u.severity === 'MALWARE' || u.severity === 'CRITICAL') continue;
        for (const f of failed) if (f.name === u.name) {
          if (rowKey({ ...f, from: u.from }) === rowKey(f)) tried.add(`${f.name}@${f.to}`);
        }
        if (failedKeys.has(rowKey(u))) held.push(u);
      }
      if (!held.length) return picked;
      for (const u of held) stuck.set(`${u.name}@${u.to}`, 'failed');
    }
  };
  const reasonOf = (gone) => (gone.reason === 'closed' && tried.has(`${gone.name}@${gone.target}`) ? 'failed' : gone.reason);
  let { upgrades, listed, warnings } = pick();
  const nothing = (reason) => ({ nothing: reason, listed: named(listed), warnings });
  if (!advisories.length) return nothing('no known advisories in package-lock.json');
  if (!upgrades.length) return nothing('no advisory has an upgrade that can go in this PR');

  let longest = 0;
  // The rounds ask npm much of the same. Kept in memory, for this plan only; one `now` keeps --before the same.
  const memo = new Map();
  // Undefined when the time ran out first.
  const resolveAll = async () => {
    const from = Date.now();
    const found = await resolveSets({
      repo, path, registry, cache, osv, now, deadline, memo, major, skip: new Set([...blocked(bodies), ...tried]),
      upgrades: upgrades.map(({ name, to, direct, open, advisories: all }) => ({ name, target: to, direct, ...(open && { open: open.map((a) => a.id) }),
        fixes: all.map(({ id, fixed }) => ({ id, fixed })) })),
    }).catch((e) => { if (e.message !== LATE) throw e; });
    longest = Math.max(longest, Date.now() - from);
    return found;
  };
  let out = await resolveAll();
  if (!out) {
    listed.push(...upgrades.map((u) => ({ ...u, reason: `not checked: ${LATE}` })));
    const used = Number(((Date.now() - started) / 60_000).toFixed(1));
    return nothing(`${LATE} after ${used} minute${used === 1 ? '' : 's'}, before any upgrade was ready; run the workflow again later`);
  }
  let late = out.late;
  // ponytail: each round resolves the whole set again; resolve only the new ones if plans get slow.
  const waits = (p) => p.reason === 'cap' || (p.reason === 'other-major' && out.dropped.some((d) => d.name === p.name));
  for (let round = 1; round < ROUNDS && !out.blocked && out.dropped.length && listed.some(waits); round++) {
    late ||= deadline - Date.now() < longest;
    if (late) break;
    for (const u of upgrades) {
      const gone = out.dropped.find((d) => d.name === u.name);
      if (gone) stuck.set(`${u.name}@${u.to}`, reasonOf(gone));
      if (gone && reasonOf(gone) === 'closed') movedTo.set(`${u.name}@${u.to}`, `${gone.name}@${gone.target}`);
    }
    const last = { upgrades, listed, warnings };
    ({ upgrades, listed, warnings } = pick());
    const next = await resolveAll();
    late = !next || next.late;
    if (!next) {
      ({ upgrades, listed, warnings } = last); // the round before this one is complete
      break;
    }
    out = next;
  }
  if (out.blocked) return nothing(out.blocked);
  const cut = late ? `planning reached its limit of ${limit} minute${limit === 1 ? '' : 's'}, so not everything was tried` : undefined;
  const kept = [];
  for (const u of upgrades) {
    const done = out.upgraded.find((d) => d.name === u.name);
    // The installed target can be past an advisory that has no fix on this major: only what still covers it is open.
    if (done) kept.push({ ...u, to: done.target, remaining: done.remaining, ...(done.peerRange !== undefined && { peerRange: done.peerRange, ...(done.peerDev && { peerDev: true }) }), ...(done.along && { along: done.along }), ...(u.open && { open: u.open.filter((a) => done.open.includes(a.id)) }), ...(done.late && lateFixes(u, done)) });
    else {
      const gone = out.dropped.find((d) => d.name === u.name);
      if (reasonOf(gone) === 'closed') movedTo.set(`${u.name}@${u.to}`, `${gone.name}@${gone.target}`);
      listed.push({ ...u, reason: reasonOf(gone) });
    }
  }
  listed = named(otherMajor(listed, kept));
  // open.mjs refuses a plan with an empty file set, and there is nothing to test in one.
  const changes = (files) => Object.keys(files).length > 0;
  if (!changes(out.group)) {
    const why = [...stuck.values(), ...out.dropped.map((d) => d.reason)];
    return nothing(why.length && why.every((r) => r === REFUSED)
      ? 'the npm registry asks for a login, and the weekly fix gets no secret; it cannot update the listed packages'
      : `every upgrade could not be resolved; each is listed with its reason${cut ? `; ${cut}` : ''}`);
  }

  const leaveOneOut = out.leaveOneOut.filter((s) => changes(s.files))
    .map(({ without, includes, files }) => ({ without, includes, files }));
  const before = (list) => list.map((p) => ({ ...p, before: versionsOf(packages, p.name) }));
  // The names in the lockfile now: the job that writes the PR compares the tested lockfile with them.
  const had = [...namesIn(parseJson(readFileSync(join(dir, LOCK), 'utf8')).packages).keys()];
  const covered = await stillCovered([out.group, ...leaveOneOut.map((s) => s.files)], [...kept, ...listed], advisories, (list) => lookup(list, osv));
  const approved = approvals(dir);
  const plan = { ...(major && { major }), group: out.group, leaveOneOut, upgrades: before(withPatches(dir, withNode(dir, kept))), listed: before(listed), warnings: before(warnings), had, covered, ...(approved.length && { approved }) };
  const text = JSON.stringify(plan);
  return { plan, text, sha256: createHash('sha256').update(text).digest('hex'), ...(cut && { late: cut }) };
}

// The target was too new and an older version is used: what that one does not fix is open, and says why.
function lateFixes(u, { open, late }) {
  const left = (a) => open.includes(a.id);
  const advisories = u.advisories.filter((a) => !left(a));
  return {
    ...headline(advisories), advisories,
    open: [...u.advisories.map((a) => ({ ...a, ...late[a.id] })), ...(u.open ?? [])].filter(left),
  };
}

const versionsOf = (packages, name) => [...new Set(packages.filter((p) => p.name === name && p.version).map((p) => p.version))].sort(compare);

// A listed major may say that the pull request upgrades the other one only while it does.
const otherMajor = (listed, upgrades) => listed.map((p) => (p.reason === 'other-major' && !upgrades.some((u) => u.name === p.name)
  ? { ...p, reason: 'other-major-out' } : p));

// The installed packages in a lockfile's `packages`, one per place.
const installed = (locked) => Object.entries(locked).filter(([key]) => key.includes('node_modules/'))
  .map(([key, e]) => ({ name: e.name ?? key.split('node_modules/').at(-1), version: e.version, engines: e.engines, dev: e.dev === true,
    script: e.hasInstallScript === true && !e.inBundle })); // npm never runs a bundled package's script

// Each installed name with its versions, sorted.
function namesIn(locked) {
  const names = new Map();
  for (const { name, version } of installed(locked)) names.set(name, (names.get(name) ?? new Set()).add(version));
  return new Map([...names].sort(([a], [b]) => (a < b ? -1 : 1)));
}

// Adds the Node range the project states to each upgrade whose old versions all allow the oldest Node in it.
function withNode(dir, upgrades) {
  const file = join(dir, 'package.json');
  const states = existsSync(file) ? parseJson(readFileSync(file, 'utf8'))?.engines?.node : undefined;
  const oldest = lowest(states);
  if (!oldest) return upgrades;
  const packages = installed(parseJson(readFileSync(join(dir, LOCK), 'utf8')).packages);
  return upgrades.map((u) => (packages.every((p) => p.name !== u.name || !u.from.includes(p.version) || allows(p.engines, oldest))
    ? { ...u, statesNode: states } : u));
}

// `patched`: the packages of an upgrade that patch-package has a patch for, made for another version. It fails npm ci if it no
// longer applies. Files are `name+1.0.0.patch`, with `@scope+` or `parent++` before the name and maybe `+001+text` or `.dev` after.
// ponytail: only the default folder; read --patch-dir from the scripts if someone uses it.
function withPatches(dir, upgrades) {
  let files;
  try { files = readdirSync(join(dir, 'patches')); } catch { return upgrades; }
  const patches = files.filter((f) => f.endsWith('.patch')).map((f) => f.replace(/(\.dev)?\.patch$/, '').split('++').at(-1));
  const outdated = ({ name, to }) => {
    const start = `${name.replace('/', '+')}+`;
    return patches.some((p) => p.startsWith(start) && /^\d/.test(p.slice(start.length)) && p.slice(start.length).split('+')[0] !== to);
  };
  return upgrades.map((u) => {
    const patched = [u, ...(u.along ?? [])].filter(outdated).map((p) => p.name);
    return patched.length ? { ...u, patched } : u;
  });
}

// The packages whose install script npm 12 runs only because package.json's allowScripts approves the installed version:
// name -> the versions that are not news to the user. As npm reads the keys: `name@1.2.3`, or exact versions joined by
// `||`. One without a version covers every version, and `false` wins. npm ignores a range.
function approvals(dir) {
  const file = join(dir, 'package.json');
  const allow = existsSync(file) ? parseJson(readFileSync(file, 'utf8'))?.allowScripts : undefined;
  if (!allow || typeof allow !== 'object') return [];
  const keys = Object.entries(allow).map(([key, value]) => {
    const at = key.indexOf('@', 1);
    const versions = at < 0 ? ['*'] : key.slice(at + 1).split('||').map((v) => v.trim());
    return { name: at < 0 ? key : key.slice(0, at), versions, value };
  }).filter((k) => typeof k.value === 'boolean' && (['', '*'].includes(k.versions.join()) || k.versions.every((v) => VERSION.test(v))));
  const old = namesIn(parseJson(readFileSync(join(dir, LOCK), 'utf8')).packages);
  return [...new Set(keys.map((k) => k.name))].sort().flatMap((name) => {
    const mine = keys.filter((k) => k.name === name);
    if (!old.has(name) || mine.some((k) => ['', '*'].includes(k.versions.join()))) return [];
    const pinned = (value) => mine.filter((k) => k.value === value).flatMap((k) => k.versions);
    if (![...old.get(name)].some((v) => pinned(true).includes(v) && !pinned(false).includes(v))) return [];
    return [{ name, versions: [...new Set([...pinned(true), ...pinned(false), ...old.get(name)])] }];
  });
}

const lockedIn = (files) => parseJson(files[Object.keys(files).find((f) => f.split('/').at(-1) === LOCK)]).packages;

// "name@version" -> the ids that cover it, for each version of the listed packages that a file set installs.
// A version that is not in here was not looked up.
async function stillCovered(sets, listed, advisories, lookup) {
  const names = new Set(listed.map((p) => p.name));
  const found = new Map();
  for (const files of sets) {
    let locked;
    try { locked = installed(lockedIn(files)); } catch { continue; } // not npm's lockfile
    for (const { name, version } of locked) if (names.has(name) && version) found.set(`${name}@${version}`, { name, version });
  }
  const known = (a) => `${a.package}@${a.version}`;
  const before = new Set(advisories.map(known));
  const fresh = [...found].filter(([key]) => !before.has(key));
  let more;
  // The upgrades themselves are checked in resolve.mjs, so a failure here only keeps these packages under "left out".
  try { more = fresh.length ? await lookup(fresh.map(([, p]) => p)) : []; } catch { return {}; }
  const out = Object.fromEntries([...found.keys()].map((key) => [key, []]));
  for (const a of [...advisories, ...more]) if (Object.hasOwn(out, known(a))) out[known(a)].push(a.id);
  return out;
}

// What the tested lockfile really holds: npm can go past a target, and can move a package nobody asked for.
function asInstalled({ upgrades, listed, warnings, had, covered = {}, approved = [] }, files) {
  let locked;
  try { locked = lockedIn(files); } catch { return { upgrades, listed, warnings }; } // not npm's lockfile: the plan's versions stay
  const packages = installed(locked);
  const names = new Set(upgrades.map((u) => u.name));
  const after = namesIn(locked);
  const old = new Set(had);
  const left = (p) => {
    const now = versionsOf(packages, p.name);
    // Another major of an upgraded package: only its own versions count.
    const same = names.has(p.name) ? p.from.every((v) => now.includes(v)) : now.join() === p.before.join();
    return same ? p : { ...p, now };
  };
  // Changed, and none of its advisories covers a version that is installed now.
  const done = (p) => {
    if (!p.now || !p.advisories?.length) return p;
    const ids = new Set([...p.advisories, ...(p.open ?? [])].map((a) => a.id));
    const clear = (v) => Object.hasOwn(covered, `${p.name}@${v}`) && !covered[`${p.name}@${v}`].some((id) => ids.has(id));
    return p.now.every(clear) ? { ...p, fixed: true } : p;
  };
  // Only development tools moved: every copy of each one is `dev` in the lockfile. If it cannot be told, no.
  const moved = new Set(upgrades.flatMap((u) => [u.name, ...(u.along ?? []).map((a) => a.name)]));
  const devOnly = moved.size > 0 && [...moved].every((name) => {
    const copies = packages.filter((p) => p.name === name);
    return copies.length > 0 && copies.every((p) => p.dev);
  });
  // Approved at the old version only: npm 12 skips the new one's install script, and `npm ci` still exits 0.
  const unapproved = approved.map(({ name, versions }) => ({ name,
    versions: versionsOf(packages.filter((p) => p.script), name).filter((v) => !versions.includes(v)) })).filter((p) => p.versions.length);
  return {
    devOnly, ...(unapproved.length && { unapproved }),
    upgrades: upgrades.map((u) => {
      const own = versionsOf(packages, u.name).filter((v) => !isMajor(v, u.to));
      // The lowest one at or past the target, a new one first: another parent's copy may have been there already.
      // `to` stays the target, which the marker of a closed PR is compared with.
      const fixed = own.filter((v) => compare(v, u.to) >= 0);
      const now = fixed.find((v) => !u.before.includes(v)) ?? fixed[0];
      const engines = packages.find((p) => p.name === u.name && p.version === now)?.engines;
      const newer = u.statesNode !== undefined && allows(engines, lowest(u.statesNode)) === false;
      // One that is an upgrade itself has its own row; one this set does not hold did not move.
      const along = u.along?.filter((a) => !names.has(a.name) && versionsOf(packages, a.name).includes(a.to));
      return { ...u, now, needsNode: newer ? engines.node : undefined, remaining: olderCopies(locked, u.name, u.to), ...(along && { along }) };
    }),
    listed: listed.map(left).map(done), warnings: warnings.map(left),
    ...(had && {
      added: [...after].filter(([name]) => !old.has(name)).map(([name, versions]) => ({ name, versions: [...versions].sort(compare) })),
      removed: had.filter((name) => !after.has(name)).length,
    }),
  };
}

/**
 * prBody's selection for the tested file set: 0 is `group`, n is `leaveOneOut[n - 1]`.
 * `noInstall` and `failed` are try.sh's lists of the sets where `npm ci` failed and of all that failed ("0,2", or "none");
 * anything else counts as unknown.
 */
export function selectionFor({ upgrades, listed, warnings, leaveOneOut, group, had, covered, approved }, index, noInstall, failed) {
  const n = Number(index);
  if (n === 0) return asInstalled({ upgrades, listed, warnings, had, covered, approved }, group);
  const set = leaveOneOut[n - 1];
  if (!set) throw new Error(`the plan has no file set ${index}`);
  const has = (u) => set.includes.includes(u.name);
  const numbers = (list) => /^(none|\d+(,\d+)*)$/.test(list ?? '') ? list.split(',').filter((s) => s !== 'none').map(Number) : undefined;
  const broken = numbers(noInstall), tried = numbers(failed);
  const what = (sets, tests) => {
    const failed = broken && sets.filter((s) => broken.includes(s)).length;
    if (failed === 0) return tests;
    return failed === sets.length ? 'npm ci failed' : 'npm ci or the tests failed';
  };
  const why = (u) => {
    if (!set.without) {
      // The set that failed and holds just this one more, if there was one.
      const added = tried?.find((s) => {
        const names = s ? leaveOneOut[s - 1]?.includes : upgrades.map((p) => p.name);
        return names?.length === set.includes.length + 1 && names.includes(u.name) && set.includes.every((name) => names.includes(name));
      });
      if (added !== undefined) return `left out: ${what([added], 'the tests failed')} with it added.`;
      if (set.includes.length > 1) return 'left out: no larger set of upgrades passed the tests.';
      return `left out: ${what(tried ?? [...Array(n).keys()], 'the tests failed')} with every larger set that was tried.`;
    }
    return u.name === set.without
      ? `left out: ${what([0], 'the tests did not pass')} with every upgrade together.`
      : `left out: it does not resolve without ${set.without}.`;
  };
  // Only if npm ci failed in every set tried with it: once it installs, its patch is not the problem.
  const patch = (u) => {
    const sets = tried?.filter((s) => !s || leaveOneOut[s - 1]?.includes.includes(u.name)) ?? [];
    return u.patched && broken && sets.length && sets.every((s) => broken.includes(s)) ? ` ${patchNote(u.patched)}.` : '';
  };
  const out = upgrades.filter((u) => !has(u)).map((u) => ({ ...u, reason: why(u) + patch(u) }));
  const kept = upgrades.filter(has);
  return asInstalled({ upgrades: kept, listed: [...otherMajor(listed, kept), ...out], warnings, had, covered, approved }, set.files);
}
