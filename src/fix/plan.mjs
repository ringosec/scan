// Turns a repo's dependency advisories into the plan the weekly fix workflow runs: plan.json, its exact
// text and sha256. There are no reachability verdicts yet, so every upgrade is marked unsure.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { chooseLocks, lookupAdvisories, readLockfile } from '../advisories.mjs';
import { allows, lowest } from './node-range.mjs';
import { readNotNow } from './not-now.mjs';
import { lockFolder, olderCopies, REFUSED, resolveUpgrades } from './resolve.mjs';
import { blocked, compare, headline, isMajor, isUrgent, select } from './select.mjs';

const LOCK = 'package-lock.json';
const PNPM_LOCK = 'pnpm-lock.yaml';
const YARN_LOCK = 'yarn.lock';
const ROUNDS = 5; // most times the places of packages that do not resolve are filled again

// The folder with the lockfile for `path`, as resolve.mjs picks it.
// Checked before the lockfile is read, so nothing from outside the repo is sent to OSV.
export function lockDir(repo, path, pnpm = false, yarn = false) {
  const top = realpathSync(repo);
  const inside = (p) => p === top || p.startsWith(top + sep);
  const dir = inside(resolve(top, path)) ? lockFolder(top, path) : null;
  const lock = dir && join(dir, LOCK);
  if (!dir || (existsSync(lock) && !inside(realpathSync(lock)))) throw new Error(`the lockfile at "${path}" is outside the repo`);
  if (existsSync(join(dir, 'npm-shrinkwrap.json'))) throw new Error(`npm-shrinkwrap.json is not supported (at "${path}")`);
  // An old package-lock.json does not count when package.json names another package manager.
  const { read } = chooseLocks(dir);
  const other = !read.includes(LOCK) && read[0];
  if (yarn && other && [PNPM_LOCK, YARN_LOCK].every((f) => existsSync(join(dir, f))) && read.join() !== PNPM_LOCK) {
    throw new Error(`"${path}" has two lockfiles, ${PNPM_LOCK} and ${YARN_LOCK}; keep the one you install from`);
  }
  if (other && !(other === PNPM_LOCK ? pnpm : yarn)) {
    const known = ['npm', pnpm && 'pnpm', yarn && 'Yarn 1'].filter(Boolean);
    const list = known.length > 1 ? `${known.slice(0, -1).join(', ')} and ${known.at(-1)}` : known[0];
    throw new Error(`the weekly fix is ${list} only for now, and "${path}" has a ${other}`);
  }
  if (other && existsSync(lock)) throw new Error(`"${path}" has both ${LOCK} and ${other}: remove the one you do not use`);
  if (other && !inside(realpathSync(join(dir, other)))) throw new Error(`the lockfile at "${path}" is outside the repo`);
  return dir;
}

// The weekly fix is npm only and reads the top of the repository: the same check `init --fix` makes.
export function weeklyFixReads(dir) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).replace(/\n$/, '');
    readLockfile(lockDir(top, '.'));
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {object} input
 * @param {string} input.repo the checkout
 * @param {string} [input.path] folder with the package.json and lockfile, relative to repo
 * @param {(string | {number: number, body: string})[]} [input.closed] earlier closed, unmerged PRs, or only their bodies
 * @param {number} [input.cap] most packages in one PR
 * @param {boolean} [input.urgent] only malware and critical advisories, plus what the open PR already has
 * @param {string} [input.openBody] body of our open PR, for an urgent run
 * @param {string} [input.registry] npm registry; [input.cache] npm cache; [input.osv] OSV API
 * @param {boolean} [input.pnpm] also plan pnpm projects. On in the workflow, off in `ringosec fix`, which is npm only
 * @param {boolean} [input.yarn] also plan Yarn 1 projects. Off in the workflow and in `ringosec fix`
 * @param {Date} [input.now] for the release age cutoff and the not-now dates
 * @returns {Promise<{plan: object, text: string, sha256: string}
 *   | {nothing: string, listed: object[], warnings: object[]}>} write `text` as is: sha256 is of its bytes
 */
export async function planFix({
  repo, path = '.', closed, cap, urgent = false, openBody = '', registry, cache, osv, now, pnpm = false, yarn = false,
  lookup = lookupAdvisories, resolveSets = resolveUpgrades,
}) {
  const notNow = readNotNow(repo, now);
  const dir = lockDir(repo, path, pnpm, yarn);
  const lockfile = [LOCK, PNPM_LOCK, YARN_LOCK].find((f) => existsSync(join(dir, f)));
  const { packages } = readLockfile(dir, { pnpm: pnpm || yarn, file: lockfile });
  const npm = lockfile === LOCK;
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
  const inPr = urgent ? [...blocked([openBody])].map((pair) => [pair.slice(0, pair.lastIndexOf('@')), pair.slice(pair.lastIndexOf('@') + 1)]) : [];
  const keep = inPr.map(([name]) => name);
  // Without this, every urgent run would remake the open PR.
  const idle = (list) => urgent && !list.some((u) => isUrgent(u) && !inPr.some(([name, at]) => name === u.name && compare(at, u.to) >= 0));
  const IDLE = 'nothing urgent: no new upgrade for a malware or critical advisory';
  const pick = () => select({ advisories, verdicts: [], closed: bodies, cap, stuck, urgent, keep, notNow });
  let { upgrades, listed, warnings } = pick();
  const nothing = (reason) => ({ nothing: reason, listed: named(listed), warnings });
  if (!advisories.length) return nothing(`no known advisories in ${lockfile}`);
  if (idle(upgrades)) return nothing(IDLE);
  if (!upgrades.length) return nothing('no advisory has an upgrade that can go in this PR');

  const resolveAll = () => resolveSets({
    repo, path, registry, cache, osv, now, pnpm, yarn, skip: blocked(bodies),
    upgrades: upgrades.map(({ name, to, direct, open, advisories: all }) => ({ name, target: to, direct, ...(open && { open: open.map((a) => a.id) }),
      // Only a package with a fix below its target can take an older version.
      ...(all.some((a) => a.fixed !== to) && { fixes: all.map(({ id, fixed }) => ({ id, fixed })) }) })),
  });
  let out = await resolveAll();
  // ponytail: each round resolves the whole set again; resolve only the new ones if plans get slow.
  const waits = (p) => p.reason === 'cap' || (p.reason === 'other-major' && out.dropped.some((d) => d.name === p.name));
  for (let round = 1; round < ROUNDS && !out.blocked && out.dropped.length && listed.some(waits); round++) {
    for (const u of upgrades) {
      const gone = out.dropped.find((d) => d.name === u.name);
      if (gone) stuck.set(`${u.name}@${u.to}`, gone.reason);
      if (gone?.reason === 'closed') movedTo.set(`${u.name}@${u.to}`, `${gone.name}@${gone.target}`);
    }
    ({ upgrades, listed, warnings } = pick());
    out = await resolveAll();
  }
  if (out.blocked) return nothing(out.blocked);
  const kept = [];
  for (const u of upgrades) {
    const done = out.upgraded.find((d) => d.name === u.name);
    // The installed target can be past an advisory that has no fix on this major: only what still covers it is open.
    if (done) kept.push({ ...u, to: done.target, remaining: done.remaining, ...(done.peerRange !== undefined && { peerRange: done.peerRange }), ...(done.along && { along: done.along }), ...(u.open && { open: u.open.filter((a) => done.open.includes(a.id)) }), ...(done.late && lateFixes(u, done)) });
    else {
      const gone = out.dropped.find((d) => d.name === u.name);
      if (gone.reason === 'closed') movedTo.set(`${u.name}@${u.to}`, `${gone.name}@${gone.target}`);
      listed.push({ ...u, reason: gone.reason });
    }
  }
  listed = named(otherMajor(listed, kept));
  if (idle(kept)) return nothing(IDLE);
  // open.mjs refuses a plan with an empty file set, and there is nothing to test in one.
  const changes = (files) => Object.keys(files).length > 0;
  if (!changes(out.group)) {
    const why = [...stuck.values(), ...out.dropped.map((d) => d.reason)];
    return nothing(why.length && why.every((r) => r === REFUSED)
      ? 'the npm registry asks for a login, and the weekly fix gets no secret; it cannot update the listed packages'
      : 'every upgrade could not be resolved; each is listed with its reason');
  }

  const leaveOneOut = out.leaveOneOut.filter((s) => changes(s.files))
    .map(({ without, includes, files }) => ({ without, includes, files }));
  const before = (list) => list.map((p) => ({ ...p, before: versionsOf(packages, p.name) }));
  // The names in the lockfile now: the job that writes the PR compares the tested lockfile with them.
  // ponytail: npm only, as is the Node range below; the other lockfiles need their own reader for both.
  const had = npm ? [...namesIn(JSON.parse(readFileSync(join(dir, LOCK), 'utf8')).packages).keys()] : undefined;
  const plan = { group: out.group, leaveOneOut, upgrades: before(npm ? withNode(dir, kept) : kept), listed: before(listed), warnings: before(warnings), had };
  const text = JSON.stringify(plan);
  return { plan, text, sha256: createHash('sha256').update(text).digest('hex') };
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
  .map(([key, e]) => ({ name: e.name ?? key.split('node_modules/').at(-1), version: e.version, engines: e.engines }));

// Each installed name with its versions, sorted.
function namesIn(locked) {
  const names = new Map();
  for (const { name, version } of installed(locked)) names.set(name, (names.get(name) ?? new Set()).add(version));
  return new Map([...names].sort(([a], [b]) => (a < b ? -1 : 1)));
}

// Adds the Node range the project states to each upgrade whose old versions all allow the oldest Node in it.
function withNode(dir, upgrades) {
  const file = join(dir, 'package.json');
  const states = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))?.engines?.node : undefined;
  const oldest = lowest(states);
  if (!oldest) return upgrades;
  const packages = installed(JSON.parse(readFileSync(join(dir, LOCK), 'utf8')).packages);
  return upgrades.map((u) => (packages.every((p) => p.name !== u.name || !u.from.includes(p.version) || allows(p.engines, oldest))
    ? { ...u, statesNode: states } : u));
}

// What the tested lockfile really holds: npm can go past a target, and can move a package nobody asked for.
function asInstalled({ upgrades, listed, warnings, had }, files) {
  const file = Object.keys(files).find((f) => f.split('/').at(-1) === LOCK);
  let locked;
  try { locked = JSON.parse(files[file]).packages; } catch { return { upgrades, listed, warnings }; } // not npm's lockfile: the plan's versions stay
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
  return {
    upgrades: upgrades.map((u) => {
      const own = versionsOf(packages, u.name).filter((v) => !isMajor(v, u.to));
      // The lowest one at or past the target; `to` stays the target, which the marker of a closed PR is compared with.
      const now = own.find((v) => compare(v, u.to) >= 0);
      const engines = packages.find((p) => p.name === u.name && p.version === now)?.engines;
      const newer = u.statesNode !== undefined && allows(engines, lowest(u.statesNode)) === false;
      // One that is an upgrade itself has its own row; one this set does not hold did not move.
      const along = u.along?.filter((a) => !names.has(a.name) && versionsOf(packages, a.name).includes(a.to));
      return { ...u, now, needsNode: newer ? engines.node : undefined, remaining: olderCopies(locked, u.name, u.to), ...(along && { along }) };
    }),
    listed: listed.map(left), warnings: warnings.map(left),
    ...(had && {
      added: [...after].filter(([name]) => !old.has(name)).map(([name, versions]) => ({ name, versions: [...versions].sort(compare) })),
      removed: had.filter((name) => !after.has(name)).length,
    }),
  };
}

/**
 * prBody's selection for the tested file set: 0 is `group`, n is `leaveOneOut[n - 1]`.
 * `noInstall` is try.sh's list of the sets where `npm ci` failed ("0,2", or "none"); anything else counts as unknown.
 */
export function selectionFor({ upgrades, listed, warnings, leaveOneOut, group, had }, index, noInstall) {
  const n = Number(index);
  if (n === 0) return asInstalled({ upgrades, listed, warnings, had }, group);
  const set = leaveOneOut[n - 1];
  if (!set) throw new Error(`the plan has no file set ${index}`);
  const has = (u) => set.includes.includes(u.name);
  const broken = /^(none|\d+(,\d+)*)$/.test(noInstall ?? '') ? noInstall.split(',').filter((s) => s !== 'none').map(Number) : undefined;
  const install = Object.keys(group).some((f) => f.endsWith(PNPM_LOCK)) ? 'pnpm install' : Object.keys(group).some((f) => f.endsWith(YARN_LOCK)) ? 'yarn install' : 'npm ci';
  const what = (sets, tests) => {
    const failed = broken && sets.filter((s) => broken.includes(s)).length;
    if (failed === 0) return tests;
    return failed === sets.length ? `${install} failed` : `${install} or the tests failed`;
  };
  const why = (u) => {
    if (!set.without) return `left out: ${what([...Array(n).keys()], 'the tests failed')} with every larger set that was tried.`;
    return u.name === set.without
      ? `left out: ${what([0], 'the tests did not pass')} with every upgrade together.`
      : `left out: it does not resolve without ${set.without}.`;
  };
  const out = upgrades.filter((u) => !has(u)).map((u) => ({ ...u, reason: why(u) }));
  const kept = upgrades.filter(has);
  return asInstalled({ upgrades: kept, listed: [...otherMajor(listed, kept), ...out], warnings, had }, set.files);
}
