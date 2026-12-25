// Turns a repo's dependency advisories into the plan the weekly fix workflow runs: plan.json, its exact
// text and sha256. There are no reachability verdicts yet, so every upgrade is marked unsure.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { lookupAdvisories, readLockfile } from '../advisories.mjs';
import { readNotNow } from './not-now.mjs';
import { resolveUpgrades } from './resolve.mjs';
import { blocked, compare, isUrgent, select } from './select.mjs';

const LOCK = 'package-lock.json';
const PNPM_LOCK = 'pnpm-lock.yaml';
const ROUNDS = 5; // most times the places of packages that do not resolve are filled again

// The folder with the lockfile for `path`, as resolve.mjs picks it: a workspace uses the root one.
// Checked before the lockfile is read, so nothing from outside the repo is sent to OSV.
export function lockDir(repo, path, pnpm = false, yarn = false) {
  const top = realpathSync(repo);
  let dir = resolve(top, path);
  const inside = (p) => p === top || p.startsWith(top + sep);
  if (inside(dir) && !existsSync(join(dir, LOCK)) && existsSync(join(top, 'package.json'))
    && JSON.parse(readFileSync(join(top, 'package.json'), 'utf8')).workspaces) dir = top;
  const lock = join(dir, LOCK);
  if (!inside(dir) || (existsSync(lock) && !inside(realpathSync(lock)))) throw new Error(`the lockfile at "${path}" is outside the repo`);
  if (existsSync(join(dir, 'npm-shrinkwrap.json'))) throw new Error(`npm-shrinkwrap.json is not supported (at "${path}")`);
  if (yarn && !existsSync(lock) && [PNPM_LOCK, 'yarn.lock'].every((f) => existsSync(join(dir, f)))) {
    throw new Error(`"${path}" has two lockfiles, ${PNPM_LOCK} and yarn.lock; keep the one you install from`);
  }
  const other = !existsSync(lock) && [PNPM_LOCK, 'yarn.lock'].find((f) => existsSync(join(dir, f)));
  const planned = other && (other === PNPM_LOCK ? pnpm : yarn) && inside(realpathSync(join(dir, other)));
  if (other && !planned) {
    const known = ['npm', pnpm && 'pnpm', yarn && 'Yarn 1'].filter(Boolean);
    const list = known.length > 1 ? `${known.slice(0, -1).join(', ')} and ${known.at(-1)}` : known[0];
    throw new Error(`the weekly fix is ${list} only for now, and "${path}" has a ${other}`);
  }
  return dir;
}

/**
 * @param {object} input
 * @param {string} input.repo the checkout
 * @param {string} [input.path] folder with the package.json and lockfile, relative to repo
 * @param {string[]} [input.closed] bodies of earlier closed, unmerged PRs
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
  const advisories = await lookup(readLockfile(dir, { pnpm: pnpm || yarn }).packages, osv);
  const stuck = new Map();
  const inPr = urgent ? [...blocked([openBody])].map((pair) => [pair.slice(0, pair.lastIndexOf('@')), pair.slice(pair.lastIndexOf('@') + 1)]) : [];
  const keep = inPr.map(([name]) => name);
  // Without this, every urgent run would remake the open PR.
  const idle = (list) => urgent && !list.some((u) => isUrgent(u) && !inPr.some(([name, at]) => name === u.name && compare(at, u.to) >= 0));
  const IDLE = 'nothing urgent: no new upgrade for a malware or critical advisory';
  const pick = () => select({ advisories, verdicts: [], closed, cap, stuck, urgent, keep, notNow });
  let { upgrades, listed, warnings } = pick();
  const nothing = (reason) => ({ nothing: reason, listed, warnings });
  if (!advisories.length) return nothing(`no known advisories in ${[LOCK, PNPM_LOCK].find((f) => existsSync(join(dir, f))) ?? 'yarn.lock'}`);
  if (idle(upgrades)) return nothing(IDLE);
  if (!upgrades.length) return nothing('no advisory has an upgrade that can go in this PR');

  const resolveAll = () => resolveSets({
    repo, path, registry, cache, osv, now, pnpm, yarn, skip: blocked(closed ?? []),
    upgrades: upgrades.map(({ name, to, direct }) => ({ name, target: to, direct })),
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
    if (done) kept.push({ ...u, to: done.target, remaining: done.remaining });
    else listed.push({ ...u, reason: out.dropped.find((d) => d.name === u.name).reason });
  }
  if (idle(kept)) return nothing(IDLE);
  // open.mjs refuses a plan with an empty file set, and there is nothing to test in one.
  const changes = (files) => Object.keys(files).length > 0;
  if (!changes(out.group)) return nothing('every upgrade could not be resolved; each is listed with its reason');

  const leaveOneOut = out.leaveOneOut.filter((s) => changes(s.files))
    .map(({ without, includes, files }) => ({ without, includes, files }));
  const plan = { group: out.group, leaveOneOut, upgrades: kept, listed, warnings };
  const text = JSON.stringify(plan);
  return { plan, text, sha256: createHash('sha256').update(text).digest('hex') };
}

/** prBody's selection for the tested file set: 0 is `group`, n is `leaveOneOut[n - 1]`. */
export function selectionFor({ upgrades, listed, warnings, leaveOneOut }, index) {
  const n = Number(index);
  if (n === 0) return { upgrades, listed, warnings };
  const set = leaveOneOut[n - 1];
  if (!set) throw new Error(`the plan has no file set ${index}`);
  const has = (u) => set.includes.includes(u.name);
  const why = (u) => {
    if (!set.without) return 'left out: the tests failed with every larger set that was tried.';
    return u.name === set.without
      ? 'left out: the tests did not pass with every upgrade together.'
      : `left out: it does not resolve without ${set.without}.`;
  };
  const out = upgrades.filter((u) => !has(u)).map((u) => ({ ...u, reason: why(u) }));
  return { upgrades: upgrades.filter(has), listed: [...listed, ...out], warnings };
}
