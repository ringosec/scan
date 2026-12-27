// try.sh says why no PR came: the install and the tests have their own reason.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));

// The summary of a try.sh run where `npm ci` runs the given shell line. `$n` counts the installs from 1; each set is one upgrade to try.
function reason(ci, testCommand, sets = 0, manifest = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-reason-'));
  try {
    const repo = join(dir, 'repo'), summary = join(dir, 'summary'), files = { 'package.json': '{"upgraded":true}' };
    const plan = JSON.stringify({ group: sets ? files : {}, leaveOneOut: Array(Math.max(sets - 1, 0)).fill({ files }) });
    mkdirSync(repo);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/sh\necho >>'${dir}/installs'\nn=$(($(wc -l <'${dir}/installs')))\n${ci}\n`);
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, 'plan.json'), plan);
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 30_000 });
    const run = spawnSync('bash', [script], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 60_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: join(dir, 'output'),
        GITHUB_STEP_SUMMARY: summary,
        PLAN_FILE: join(dir, 'plan.json'),
        PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
        TARGET_PATH: '.',
        TEST_COMMAND: testCommand,
      },
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return readFileSync(summary, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('npm ci fails on the base commit: private packages and no secrets', () => {
  const said = reason('exit 1', 'true');
  assert.match(said, /npm ci fails on the base commit \(exit 1\)/);
  assert.match(said, /private packages are not reachable.*no secrets/i);
  assert.doesNotMatch(said, /test-command/);
});

test('the tests fail on the base commit: names test-command', () => {
  const said = reason('exit 0', 'exit 3');
  assert.match(said, /tests fail on the base commit \(exit 3\)/);
  assert.match(said, /test-command/);
  assert.ok(said.includes(`Node ${process.version}`), said);
  assert.match(said, /\.nvmrc or \.node-version/);
  assert.doesNotMatch(said, /private/);
});

test('one dropped download is retried and costs no PR', () => {
  assert.match(reason('[ $n != 2 ]', 'true', 1), /tests pass with file set 0/);
});

test('no upgrade set installs: says so, and does not blame the tests', () => {
  const said = reason('[ $n = 1 ]', 'true', 2);
  assert.match(said, /npm ci fails with every candidate set of upgrades/);
  assert.doesNotMatch(said, /tests fail/);
});

test('some sets do not install and the rest fail the tests: gives both', () => {
  // Install 1 is the base, 2 is set 0. Every later one fails: set 0's second run, then set 1.
  const said = reason('[ $n -le 2 ]', '! grep -q upgraded package.json', 2);
  assert.match(said, /tests fail with every candidate set of upgrades that installed \(npm ci failed on 1 of 2\)/);
});

const onlyTestsFail = '[ "$1" = ci ]';
const buildFirst = /If the tests need a build first, set test-command: npm run build && npm test/;

test('the default tests fail on the base commit and there is a build script: names the build step', () => {
  const said = reason(onlyTestsFail, 'npm test', 0, { scripts: { build: 'tsc PLANTED', test: 'node --test' } });
  assert.match(said, /tests fail on the base commit \(exit 1\)/);
  assert.match(said, buildFirst);
  assert.doesNotMatch(said, /PLANTED/);
});

for (const [name, ci, command, scripts] of [
  ['a custom test-command', 'exit 0', 'exit 3', { build: 'tsc', test: 'node --test' }],
  ['no build script', onlyTestsFail, 'npm test', { test: 'node --test' }],
  ['npm ci failed', 'exit 1', 'npm test', { build: 'tsc', test: 'node --test' }],
  ['the test script builds already', onlyTestsFail, 'npm test', { build: 'tsc', test: 'npm run build && node --test' }],
  ['pretest builds already', onlyTestsFail, 'npm test', { build: 'tsc', pretest: 'npm run build', test: 'node --test' }],
]) {
  test(`no build hint: ${name}`, () => {
    const said = reason(ci, command, 0, { scripts });
    assert.match(said, /fails? on the base commit/);
    assert.doesNotMatch(said, buildFirst);
  });
}

const browsersFirst = /If the tests need Playwright browsers first, set test-command: npx playwright install --with-deps && npm test\./;

test('the default tests fail on the base commit and run `playwright test`: names the browser install', () => {
  const said = reason(onlyTestsFail, 'npm test', 0, { scripts: { test: 'playwright test PLANTED' } });
  assert.match(said, /tests fail on the base commit \(exit 1\)/);
  assert.match(said, browsersFirst);
  assert.doesNotMatch(said, /PLANTED/);
  const both = reason(onlyTestsFail, 'npm test', 0, { scripts: { build: 'tsc', test: 'playwright test' } });
  assert.match(both, /If the tests need a build and Playwright browsers first, set test-command: npm run build && npx playwright install --with-deps && npm test\./);
});

for (const [name, command, manifest] of [
  ['a custom test-command', 'exit 3', { scripts: { test: 'playwright test' } }],
  ['the test script installs them', 'npm test', { scripts: { test: 'playwright install && playwright test' } }],
  ['Playwright is only a dependency', 'npm test', { scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1' } }],
]) {
  test(`no browser hint: ${name}`, () => {
    const said = reason(command === 'npm test' ? onlyTestsFail : 'exit 0', command, 0, manifest);
    assert.match(said, /tests fail on the base commit/);
    assert.doesNotMatch(said, /Playwright browsers/);
  });
}
