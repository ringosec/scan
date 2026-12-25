// Turns a repo's dependency advisories into the plan the weekly fix workflow runs: plan.json, its exact
// text and sha256. There are no reachability verdicts yet, so every upgrade is marked unsure.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { lookupAdvisories, readLockfile } from '../advisories.mjs';
import { resolveUpgrades } from './resolve.mjs';
import { blocked, compare, isMajor, select } from './select.mjs';

const LOCK = 'package-lock.json';
const ROUNDS = 5; // most times the places of packages that do not resolve are filled again

// The folder with the lockfile for `path`, as resolve.mjs picks it: a workspace uses the root one.
// Checked before the lockfile is read, so nothing from outside the repo is sent to OSV.
export function lockDir(repo, path) {
  const top = realpathSync(repo);
  let dir = resolve(top, path);
  const inside = (p) => p === top || p.startsWith(top + sep);
  if (inside(dir) && !existsSync(join(dir, LOCK)) && existsSync(join(top, 'package.json'))
    && JSON.parse(readFileSync(join(top, 'package.json'), 'utf8')).workspaces) dir = top;
  const lock = join(dir, LOCK);
  if (!inside(dir) || (existsSync(lock) && !inside(realpathSync(lock)))) throw new Error(`the lockfile at "${path}" is outside the repo`);
  if (existsSync(join(dir, 'npm-shrinkwrap.json'))) throw new Error(`npm-shrinkwrap.json is not supported (at "${path}")`);
  const other = !existsSync(lock) && ['pnpm-lock.yaml', 'yarn.lock'].find((f) => existsSync(join(dir, f)));
  if (other) throw new Error(`the weekly fix is npm only for now, and "${path}" has a ${other}`);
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
 * @param {string[]} [input.closed] bodies of earlier closed, unmerged PRs
 * @param {number} [input.cap] most packages in one PR
 * @param {string} [input.registry] npm registry; [input.cache] npm cache; [input.osv] OSV API
 * @param {Date} [input.now] for the release age cutoff
 * @returns {Promise<{plan: object, text: string, sha256: string}
 *   | {nothing: string, listed: object[], warnings: object[]}>} write `text` as is: sha256 is of its bytes
 */
export async function planFix({
  repo, path = '.', closed, cap, registry, cache, osv, now,
  lookup = lookupAdvisories, resolveSets = resolveUpgrades,
}) {
  const { packages } = readLockfile(lockDir(repo, path));
  const advisories = await lookup(packages, osv);
  const stuck = new Map();
  const pick = () => select({ advisories, verdicts: [], closed, cap, stuck });
  let { upgrades, listed, warnings } = pick();
  const nothing = (reason) => ({ nothing: reason, listed, warnings });
  if (!advisories.length) return nothing('no known advisories in package-lock.json');
  if (!upgrades.length) return nothing('no advisory has an upgrade that can go in this PR');

  const resolveAll = () => resolveSets({
    repo, path, registry, cache, osv, now, skip: blocked(closed ?? []),
    upgrades: upgrades.map(({ name, to, direct, open }) => ({ name, target: to, direct, ...(open && { open: open.map((a) => a.id) }) })),
  });
  let out = await resolveAll();
  // ponytail: each round resolves the whole set again; resolve only the new ones if plans get slow.
  for (let round = 1; round < ROUNDS && out.dropped.length && listed.some((p) => p.reason === 'cap'); round++) {
    for (const u of upgrades) {
      const gone = out.dropped.find((d) => d.name === u.name);
      if (gone) stuck.set(`${u.name}@${u.to}`, gone.reason);
    }
    ({ upgrades, listed, warnings } = pick());
    out = await resolveAll();
  }
  const kept = [];
  for (const u of upgrades) {
    const done = out.upgraded.find((d) => d.name === u.name);
    // The installed target can be past an advisory that has no fix on this major: only what still covers it is open.
    if (done) kept.push({ ...u, to: done.target, remaining: done.remaining, ...(u.open && { open: u.open.filter((a) => done.open.includes(a.id)) }) });
    else listed.push({ ...u, reason: out.dropped.find((d) => d.name === u.name).reason });
  }
  // open.mjs refuses a plan with an empty file set, and there is nothing to test in one.
  const changes = (files) => Object.keys(files).length > 0;
  if (!changes(out.group)) return nothing('every upgrade could not be resolved; each is listed with its reason');

  const leaveOneOut = out.leaveOneOut.filter((s) => changes(s.files))
    .map(({ without, includes, files }) => ({ without, includes, files }));
  const before = (list) => list.map((p) => ({ ...p, before: versionsOf(packages, p.name) }));
  const plan = { group: out.group, leaveOneOut, upgrades: before(kept), listed: before(listed), warnings: before(warnings) };
  const text = JSON.stringify(plan);
  return { plan, text, sha256: createHash('sha256').update(text).digest('hex') };
}

const versionsOf = (packages, name) => [...new Set(packages.filter((p) => p.name === name && p.version).map((p) => p.version))].sort(compare);

// What the tested lockfile really holds: npm can go past a target, and can move a package nobody asked for.
function asInstalled({ upgrades, listed, warnings }, files) {
  const file = Object.keys(files).find((f) => f.split('/').at(-1) === LOCK);
  let packages;
  try { packages = JSON.parse(files[file]).packages; } catch { return { upgrades, listed, warnings }; } // not npm's lockfile: the plan's versions stay
  packages = Object.entries(packages).filter(([key]) => key.includes('node_modules/'))
    .map(([key, e]) => ({ name: e.name ?? key.split('node_modules/').at(-1), version: e.version }));
  const names = new Set(upgrades.map((u) => u.name));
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
      return { ...u, now: own.find((v) => compare(v, u.to) >= 0), remaining: own.filter((v) => compare(v, u.to) < 0) };
    }),
    listed: listed.map(left), warnings: warnings.map(left),
  };
}

/**
 * prBody's selection for the tested file set: 0 is `group`, n is `leaveOneOut[n - 1]`.
 * `noInstall` is try.sh's list of the sets where `npm ci` failed ("0,2", or "none"); anything else counts as unknown.
 */
export function selectionFor({ upgrades, listed, warnings, leaveOneOut, group }, index, noInstall) {
  const n = Number(index);
  if (n === 0) return asInstalled({ upgrades, listed, warnings }, group);
  const set = leaveOneOut[n - 1];
  if (!set) throw new Error(`the plan has no file set ${index}`);
  const has = (u) => set.includes.includes(u.name);
  const broken = /^(none|\d+(,\d+)*)$/.test(noInstall ?? '') ? noInstall.split(',').filter((s) => s !== 'none').map(Number) : undefined;
  const what = (sets, tests) => {
    const failed = broken && sets.filter((s) => broken.includes(s)).length;
    if (failed === 0) return tests;
    return failed === sets.length ? 'npm ci failed' : 'npm ci or the tests failed';
  };
  const why = (u) => {
    if (!set.without) return `left out: ${what([...Array(n).keys()], 'the tests failed')} with every larger set that was tried.`;
    return u.name === set.without
      ? `left out: ${what([0], 'the tests did not pass')} with every upgrade together.`
      : `left out: it does not resolve without ${set.without}.`;
  };
  const out = upgrades.filter((u) => !has(u)).map((u) => ({ ...u, reason: why(u) }));
  return asInstalled({ upgrades: upgrades.filter(has), listed: [...listed, ...out], warnings }, set.files);
}
