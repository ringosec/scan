// Each run saves what it tried and how it ended, as one file in the customer's own workflow run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));
const up = (name) => ({ name, from: '1.0.0', to: '1.0.1' });
const abc = [up('a'), up('b'), up('c')];
// As the planner writes them: every upgrade but one, then each on its own.
const smaller = [['b', 'c'], ['a', 'c'], ['a', 'b'], ['a'], ['b'], ['c']];

// `bad` are the packages whose tests fail, `broken` those npm ci fails on, `slow` those whose tests never end.
function run({ bad = [], broken = [], slow = [], upgrades = abc, sets = smaller, limit = 60, save = true, tests = 'x' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-results-'));
  try {
    const repo = join(dir, 'repo'), bin = join(dir, 'bin'), results = join(dir, 'results.json');
    const files = (names) => ({ 'package.json': JSON.stringify({ names, scripts: { test: tests } }) });
    const plan = JSON.stringify({
      upgrades,
      group: files(upgrades.map((u) => u.name)),
      leaveOneOut: sets.map((includes) => ({ includes, files: files(includes) })),
    });
    for (const d of [repo, bin]) mkdirSync(d);
    const has = (list) => `JSON.parse(require('fs').readFileSync('package.json')).names.some((n) => ${JSON.stringify(list)}.includes(n))`;
    writeFileSync(join(dir, 'npm.cjs'), `process.exit(${has(broken)} ? 7 : 0)`);
    writeFileSync(join(dir, 'tests.cjs'), `
      require('fs').writeFileSync(${JSON.stringify(join(dir, 'env'))}, String(process.env.RESULTS_FILE));
      if (${has(slow)}) setTimeout(() => {}, 60000); else process.exit(${has(bad)} ? 1 : 0);`);
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nexec node '${join(dir, 'npm.cjs')}'\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ names: ['base'], scripts: { test: tests } }));
    writeFileSync(join(dir, 'plan.json'), plan);
    const command = tests === 'x' ? `node '${join(dir, 'tests.cjs')}'` : 'npm test';
    const done = spawnSync('bash', [script], {
      cwd: repo, encoding: 'utf8', timeout: 100_000, killSignal: 'SIGKILL',
      env: {
        PATH: `${bin}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_SHA: 'abc123',
        GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
        TARGET_PATH: '.', TEST_COMMAND: command, RINGOSEC_TRY_SECONDS: String(limit),
        ...(save && { RESULTS_FILE: results }),
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    if (!save) return existsSync(results);
    const saved = JSON.parse(readFileSync(results, 'utf8'));
    return {
      saved,
      each: Object.fromEntries(saved.upgrades.map((u) => [u.name, u.result])),
      ended: saved.tried.map((t) => `${t.upgrades.join('+')} ${t.ended}`),
      seen: existsSync(join(dir, 'env')) && readFileSync(join(dir, 'env'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('all pass: the file says what was tested, on which commit, Node and command', () => {
  const { saved, each, ended, seen } = run();
  assert.equal(saved.schemaVersion, 1);
  assert.ok(Math.abs(Date.parse(saved.date) - Date.now()) < 120_000);
  assert.deepEqual([saved.commit, saved.path, saved.node, saved.result], ['abc123', '.', process.version, 'green']);
  assert.match(saved.testCommand, /tests\.cjs/);
  assert.equal(saved.base, 'passed');
  assert.deepEqual(saved.upgrades[0], { name: 'a', from: '1.0.0', to: '1.0.1', result: 'passed' });
  assert.deepEqual(each, { a: 'passed', b: 'passed', c: 'passed' });
  assert.deepEqual(ended, ['a+b+c passed']);
  assert.equal(seen, 'undefined', 'the tests must not be told where the file goes');
});

test('one breaks the tests: only that one is marked', () => {
  const { each, ended } = run({ bad: ['b'] });
  assert.deepEqual(each, { a: 'passed', b: 'tests failed', c: 'passed' });
  assert.deepEqual(ended, ['a+b+c tests failed', 'b+c tests failed', 'a+c passed']);
});

test('one cannot be installed: that is not a failed test', () => {
  assert.deepEqual(run({ broken: ['a'] }).each, { a: 'npm ci failed', b: 'passed', c: 'passed' });
});

test('two break: one that failed alone or on top of the passing set is marked, one never tried that way stays unknown', () => {
  assert.deepEqual(run({ bad: ['a', 'b'] }).each, { a: 'tests failed', b: 'tests failed', c: 'passed' });
  assert.deepEqual(run({ bad: ['b', 'c'] }).each, { a: 'passed', b: 'tests failed', c: 'tests failed' });
  assert.deepEqual(run({ bad: ['b', 'c'], sets: [['a']] }).each, { a: 'passed', b: 'unknown', c: 'unknown' });
});

test('a single upgrade that fails is marked', () => {
  assert.deepEqual(run({ upgrades: [up('a')], sets: [], bad: ['a'] }).each, { a: 'tests failed' });
});

test('the tests already fail without upgrades: no upgrade is blamed', () => {
  const { saved, each, ended } = run({ bad: ['base'] });
  assert.deepEqual([saved.result, saved.base], ['none', 'tests failed']);
  assert.deepEqual(each, { a: 'unknown', b: 'unknown', c: 'unknown' });
  assert.deepEqual(ended, []);
  assert.equal(run({ broken: ['base'] }).saved.base, 'npm ci failed');
});

test('out of time: an upgrade that did not finish is not blamed', () => {
  const { saved, each, ended } = run({ upgrades: [up('a')], sets: [], slow: ['a'], limit: 6 });
  assert.match(saved.reason, /out of time/);
  assert.deepEqual(each, { a: 'unknown' });
  assert.deepEqual(ended, ['a out of time']);
});

test('no test script: saved too, with nothing tried', () => {
  const { saved, ended } = run({ tests: '' });
  assert.match(saved.reason, /no test script/);
  assert.equal(saved.base, 'not run');
  assert.deepEqual(ended, []);
});

test('no file is written when none is asked for', () => assert.equal(run({ save: false }), false));

test('the workflow keeps the file for 90 days in the same run, and a failed upload does not cost the PR', () => {
  const job = read('.github/workflows/fix.yml').split('\n  try:\n')[1].split('\n  open:\n')[0];
  const step = job.split('- name: Save the results')[1];
  assert.ok(step, 'the try job has the step');
  assert.match(step, /uses: actions\/upload-artifact@[0-9a-f]{40} /);
  assert.match(step, /retention-days: 90\n/);
  assert.match(step, /continue-on-error: true\n/);
  assert.match(step, /overwrite: true\n/);
  assert.ok(step.includes("name: results-${{ needs.plan.outputs.artifact || 'ringosec-plan' }}"));
  assert.ok(job.includes('results-file: ${{ runner.temp }}/ringosec-results/results.json'));
  assert.ok(step.includes('path: ${{ runner.temp }}/ringosec-results/results.json'));
  assert.ok(read('try/action.yml').includes('RESULTS_FILE: ${{ inputs.results-file }}'));
});
