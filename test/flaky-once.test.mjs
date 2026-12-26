// One flaky test must not cost the week's PR: failed tests get one second run, on the base and on the full set.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prBody } from '../src/fix/body.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));

// Runs try.sh on a base and three sets (0 is the full set). `fails` maps a run's name to how many times its tests fail.
function run(fails, { limit = 60, seconds = 0, npm = 'exit 0' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-flaky-'));
  try {
    const repo = join(dir, 'repo'), bin = join(dir, 'bin'), ran = join(dir, 'ran');
    const files = (name) => ({ 'package.json': JSON.stringify({ name }) });
    const plan = JSON.stringify({ group: files('0'), leaveOneOut: ['1', '2'].map((n) => ({ files: files(n) })) });
    for (const d of [repo, bin]) mkdirSync(d);
    writeFileSync(ran, '');
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\n${npm}\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'base' }));
    writeFileSync(join(dir, 'plan.json'), plan);
    writeFileSync(join(dir, 'tests.cjs'), `
      const fs = require('fs'), name = JSON.parse(fs.readFileSync('package.json')).name;
      fs.appendFileSync(${JSON.stringify(ran)}, name + '\\n');
      const times = fs.readFileSync(${JSON.stringify(ran)}, 'utf8').split('\\n').filter((n) => n === name).length;
      const bad = times <= (${JSON.stringify(fails)}[name] ?? 0);
      setTimeout(() => process.exit(bad ? 1 : 0), bad ? ${seconds * 1000} : 0);`);
    const done = spawnSync('bash', [script], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 50_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: `${bin}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir,
        GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
        TARGET_PATH: '.', TEST_COMMAND: `node '${join(dir, 'tests.cjs')}'`, RINGOSEC_TRY_SECONDS: String(limit),
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    const output = readFileSync(join(dir, 'output'), 'utf8');
    const get = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(output)?.[1];
    return {
      ran: readFileSync(ran, 'utf8').trim().split('\n').join(' '),
      said: readFileSync(join(dir, 'summary'), 'utf8'),
      result: get('result'), index: get('index'), flaky: get('flaky'), codes: get('exit-codes'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the base fails once: it runs again, and the summary says so', () => {
  const r = run({ base: 1 });
  assert.deepEqual([r.ran, r.result, r.index, r.flaky, r.codes], ['base base 0', 'green', '0', 'base', '{"base":0,"0":0}']);
  assert.match(r.said, /On the base commit, the tests failed once and passed when run again\./);
});

test('the base fails twice: no PR, and no third run', () => {
  const r = run({ base: 9 });
  assert.deepEqual([r.ran, r.result, r.flaky], ['base base', 'none', 'none']);
  assert.match(r.said, /the tests fail on the base commit \(exit 1\)/);
  assert.doesNotMatch(r.said, /passed when run again/);
});

test('the full set fails once: it runs again, and nothing is left out', () => {
  const r = run({ 0: 1 });
  assert.deepEqual([r.ran, r.result, r.index, r.flaky], ['base 0 0', 'green', '0', 'upgrades']);
  assert.match(r.said, /With these upgrades, the tests failed once and passed when run again\./);
});

test('both fail once', () => {
  const r = run({ base: 1, 0: 1 });
  assert.deepEqual([r.ran, r.result, r.index, r.flaky], ['base base 0 0', 'green', '0', 'both']);
});

test('the full set fails twice: smaller sets follow, one run each', () => {
  const r = run({ 0: 9, 1: 1 });
  assert.deepEqual([r.ran, r.result, r.index, r.flaky], ['base 0 0 1 2', 'green', '2', 'none']);
});

test('no time for a second run: the first result stands', () => {
  const r = run({ base: 1 }, { limit: 8, seconds: 5 });
  assert.deepEqual([r.ran, r.result], ['base', 'none']);
  assert.match(r.said, /the tests fail on the base commit/);
});

test('npm ci fails: the tests get no second run', () => {
  const r = run({}, { npm: 'exit 7' });
  assert.deepEqual([r.ran, r.result, r.flaky], ['', 'none', 'none']);
  assert.match(r.said, /npm ci fails on the base commit/);
});

test('npm ci fails on the second run: the failed tests stay the reason', () => {
  const r = run({ base: 9 }, { npm: 'echo >>"$0.runs"; [ $(($(wc -l <"$0.runs"))) = 1 ]' });
  assert.deepEqual([r.ran, r.result, r.codes], ['base', 'none', '{"base":1}']);
  assert.match(r.said, /the tests fail on the base commit \(exit 1\)/);
});

test('the PR text names the run that needed a second try, from fixed words only', () => {
  const text = (flaky) => prBody({ upgrades: [], listed: [], warnings: [] }, { baseExit: 0, exit: 0, flaky }).body;
  assert.match(text('base'), /On the base commit, the tests failed once and passed when run again\./);
  assert.match(text('upgrades'), /With these upgrades, the tests failed once and passed when run again\./);
  assert.match(text('both'), /On the base commit and with these upgrades, the tests failed once and passed when run again\./);
  for (const odd of [undefined, '', 'none', 'constructor', '**hi**']) assert.equal(text(odd), text());
  assert.doesNotMatch(text('none'), /run again/);
});

test('the word travels from the test job to the PR text, on GitHub and GitLab', () => {
  assert.ok(read('try/action.yml').includes('value: ${{ steps.try.outputs.flaky }}'));
  const yml = read('.github/workflows/fix.yml');
  assert.ok(yml.includes('flaky: ${{ steps.try.outputs.flaky }}'));
  assert.ok(yml.includes('RINGOSEC_FLAKY: ${{ needs.try.outputs.flaky }}'));
  assert.ok(read('src/fix/action.mjs').includes('flaky: env.RINGOSEC_FLAKY'));
  assert.ok(read('src/fix/gitlab.mjs').includes('flaky: tried.flaky'));
});
