// The plan step ends with a reason, or with what it has, before the job's own time limit stops it silently.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';
import { resolveUpgrades } from '../src/fix/resolve.mjs';
import { startStub } from './stub.mjs';

const { PATH, RINGOSEC_PLAN_MINUTES: MINUTES } = process.env;
const now = Date.now;
const tmp = mkdtempSync(join(tmpdir(), 'plan-deadline-'));
const repo = join(tmp, 'app');
const NAMES = ['a', 'b', 'c'];
const slow = join(tmp, 'slow'); // when it exists, npm hangs
const installs = join(tmp, 'installs');
let stub;
const version = (name, v, age) => ({ age, name, version: v, dist: { tarball: `http://127.0.0.1/${name}-${v}.tgz`, integrity: 'sha512-AAAA' } });

before(async () => {
  stub = await startStub({ packages: Object.fromEntries(NAMES.map((n) => [n, { versions: { '1.0.0': version(n, '1.0.0', 90), '1.0.1': version(n, '1.0.1', 60) } }])), vulns: [] });
  execFileSync('mkdir', [repo]);
  const dependencies = Object.fromEntries(NAMES.map((n) => [n, '1.0.0']));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }));
  // Not the sync one: the stub answers from this process.
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', `--registry=${stub.url}`, `--cache=${tmp}/cache`], { cwd: repo });
  const real = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  writeFileSync(join(tmp, 'npm'), `#!/bin/sh
[ -f '${slow}' ] && exec sleep 60
case "$1 $2" in "install "*@*) echo x >> '${installs}' ;; esac
exec '${real}' "$@"
`, { mode: 0o755 });
  process.env.PATH = `${tmp}${delimiter}${PATH}`;
});
beforeEach(() => {
  for (const file of [slow, installs]) rmSync(file, { force: true });
  delete process.env.RINGOSEC_PLAN_MINUTES;
  Date.now = now;
});
after(async () => {
  Date.now = now;
  process.env.PATH = PATH;
  if (MINUTES === undefined) delete process.env.RINGOSEC_PLAN_MINUTES; else process.env.RINGOSEC_PLAN_MINUTES = MINUTES;
  await stub?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const lookup = async (packages) => packages.filter((p) => p.version === '1.0.0')
  .map(({ name, version }) => ({ package: name, version, fixed: '1.0.1', id: `GHSA-${name}`, severity: 'HIGH', relation: 'direct', summary: 's' }));
const plan = (more) => planFix({ repo, lookup, registry: stub.url, osv: stub.url, cache: join(tmp, 'cache'), ...more });
const lockWith = (names) => ({ 'package-lock.json': JSON.stringify({ packages: Object.fromEntries(NAMES.map((n) => [`node_modules/${n}`, { version: names.includes(n) ? '1.0.1' : '1.0.0' }])) }) });

test('no result in time: a reason with the minutes, and what was not checked', { timeout: 30_000 }, async () => {
  writeFileSync(slow, '');
  process.env.RINGOSEC_PLAN_MINUTES = '0.03';
  const out = await plan();
  assert.match(out.nothing, /ran out of time after \d+(\.\d)? minutes?/);
  assert.deepEqual(out.listed.map((p) => p.name).sort(), NAMES);
  for (const p of out.listed) assert.match(p.reason, /ran out of time/);
});

// Round 1 drops a and leaves c out by the cap; round 2 would bring c in.
const rounds = (second, first = async () => {}) => {
  let calls = 0;
  return Object.assign(async ({ upgrades, deadline }) => {
    if (++calls > 1) return second(deadline);
    await first();
    const kept = upgrades.filter((u) => u.name !== 'a');
    return { upgraded: kept.map((u) => ({ ...u, remaining: [] })), dropped: [{ name: 'a', target: '1.0.1', reason: 'no' }], group: lockWith(kept.map((u) => u.name)), leaveOneOut: [] };
  }, { calls: () => calls });
};
const isRoundOne = (out) => {
  assert.deepEqual(out.plan.upgrades.map((u) => u.name), ['b']);
  assert.deepEqual(out.plan.listed.map((p) => [p.name, p.reason]).sort(), [['a', 'no'], ['c', 'cap']]);
  assert.match(out.late, /limit of/);
};

test('time runs out in round 2: the result of round 1 stands', async () => {
  // The real one, with its time already gone.
  isRoundOne(await plan({ cap: 2, resolveSets: rounds(() => resolveUpgrades({ repo, registry: stub.url, osv: stub.url, deadline: 1, upgrades: [{ name: 'b', target: '1.0.1', direct: true }] })) }));
});

test('a round 2 that cannot fit is not started', async () => {
  process.env.RINGOSEC_PLAN_MINUTES = '0.01';
  const sets = rounds(() => assert.fail('started'), () => sleep(400));
  isRoundOne(await plan({ cap: 2, resolveSets: sets }));
  assert.equal(sets.calls(), 1);
});

test('time runs out in a smaller set: the group and the finished sets stand', { timeout: 300_000 }, async () => {
  // 2 installs for the group and 1 for the first smaller set: the clock jumps in the second one.
  const count = () => (existsSync(installs) ? readFileSync(installs, 'utf8').length / 2 : 0);
  const upgrades = ['a', 'b'].map((name) => ({ name, target: '1.0.1', direct: true }));
  const ask = (deadline) => resolveUpgrades({ repo, upgrades, registry: stub.url, osv: stub.url, cache: join(tmp, 'cache'), deadline });
  const full = await ask();
  assert.equal(full.leaveOneOut.length, 2);
  assert.ok(!full.late);
  rmSync(installs);
  Date.now = () => now() + (count() >= 4 ? 1e9 : 0);
  const cut = await ask(now() + 1e8);
  assert.equal(cut.late, true);
  assert.deepEqual(cut.group, full.group);
  assert.deepEqual(cut.leaveOneOut, full.leaveOneOut.slice(0, 1));
});

test('a budget that is not a number above 0 is the default of 12 minutes', async () => {
  for (const value of ['', 'soon', '-1', '0', 'Infinity', undefined]) {
    if (value === undefined) delete process.env.RINGOSEC_PLAN_MINUTES; else process.env.RINGOSEC_PLAN_MINUTES = value;
    let left;
    await plan({ resolveSets: async ({ deadline }) => { left = deadline - now(); return { blocked: 'x', dropped: [] }; } });
    assert.ok(left > 11.8 * 60_000 && left <= 12 * 60_000, `${value}: ${left}`);
  }
});

test('enough time: the whole plan, and nothing about time', { timeout: 300_000 }, async () => {
  const out = await plan();
  assert.equal(out.late, undefined);
  assert.deepEqual(out.plan.upgrades.map((u) => u.name).sort(), NAMES);
  assert.equal(out.plan.leaveOneOut.length, 6);
});
