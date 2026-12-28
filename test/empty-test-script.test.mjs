// "Your tests pass" is the promise of every pull request, so a test script that runs nothing is no test script.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { testScript } from '../src/fix/test-script.mjs';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function project(scripts) {
  const dir = made[made.push(mkdtempSync(join(tmpdir(), 'ringosec-empty-'))) - 1], repo = join(dir, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 30_000 });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: repo, timeout: 30_000 });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts }));
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
  return { dir, repo };
}

// What the test job ends with. Its npm does nothing and succeeds.
function tryIt(scripts, { command = 'npm test', env = {} } = {}) {
  const { dir, repo } = project(scripts);
  const plan = JSON.stringify({ upgrades: [{ name: 'a', to: '1.0.1' }], group: { 'package.json': '{}' }, leaveOneOut: [] });
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/npm'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(dir, 'bin/npm'), 0o755);
  writeFileSync(join(dir, 'plan.json'), plan);
  const run = spawnSync('bash', [resolve('try/try.sh')], {
    cwd: repo, encoding: 'utf8', timeout: 50_000, killSignal: 'SIGKILL',
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'),
      PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
      TARGET_PATH: '.', TEST_COMMAND: command, ...env,
    },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return readFileSync(join(dir, 'output'), 'utf8').replace(/ringosec_[0-9a-f]{32}/g, 'END');
}

const init = (scripts) => {
  const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', project(scripts).repo], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
};

const NOTHING = ['echo "No tests yet"', "echo 'a; b' c", 'true', ':', 'exit 0', 'echo a && exit 0', 'echo a; true;', 'exit 0 && jest', 'exit 0; jest'];
const REAL = [
  'echo start && node --test', 'true && jest', 'echo a | tee log', 'echo $(jest)', 'echo "`jest`"', 'echo a & jest', 'echo a > log', 'exit 1', 'echo a || jest', 'echo a\njest', 'echoes',
];

for (const script of NOTHING) {
  test(`runs nothing: ${script}`, () => {
    assert.match(tryIt({ test: script, build: 'x' }), /^result=none$[^]*^reason=no PR: package\.json has no test script\. To check upgrades with your build script, set test-command: npm run build$/m);
    assert.match(init({ test: script }), /This repository has no test script/);
  });
}

test('everything else is a real test script', () => {
  for (const script of REAL) assert.doesNotMatch(init({ test: script }), /has no test script/, script);
  for (const script of ['echo start && node --test', 'echo a | tee log', 'echo a\njest']) assert.match(tryIt({ test: script }), /^result=green$/m, script);
});

test('npm test also runs pretest and posttest: with one of them the script is real', () => {
  for (const name of ['pretest', 'posttest']) {
    const scripts = { [name]: 'node --test', test: 'echo done' };
    assert.match(tryIt(scripts), /^result=green$/m);
    assert.doesNotMatch(init(scripts), /has no test script/);
  }
});

test('a custom test-command is taken as it is', () => {
  assert.match(tryIt({ test: 'true' }, { command: 'echo checked' }), /^result=green$/m);
  assert.match(tryIt({}, { command: 'npm test --workspaces --if-present' }), /^result=green$/m); // init suggests it when only workspaces have tests
});

// A script that throws the result away passes with every test broken. The same table for try.sh and init.
const MASKED = [
  'jest || true', 'jest ||true', 'jest || :', 'jest || exit 0', 'jest; true', 'jest;:', 'jest; exit 0', 'jest || true;\n',
  'jest || echo "tests failed"', "jest || echo 'a; $x'", 'jest || echo tests failed', 'jest || echo', 'npm run lint && jest || true',
  'jest -t "a; b" || true', "jest -t 'it\\' || true", 'jest -t "say \\"no\\"" || true', '(jest) || true',
  '(jest || true)', '(jest; exit 0);', 'jest || (exit 0)', 'jest || ( true )', 'jest || { true; }', 'jest || { exit 0; };', 'jest || node -e 0', 'jest; (exit 0)',
];
const KEPT = [
  'jest', 'jest || exit 1', 'a || true && jest', '(a || true); jest', 'jest || true | tee log',
  '(jest)', '(cd app && jest)', 'jest && (lint || true)', '(a || true) && (jest)', '(set -e; jest; true)', '(jest || true) && jest', '(jest || exit 1; true)',
  'jest || (echo failed; exit 1)', 'jest || (exit 1)', 'jest || { exit 1; }', 'jest || node report.js', 'jest || node -e x', 'jest && (exit 0)', 'jest && node -e 0', 'exit 0 & jest', 'exit 01; jest', 'jest || echo x && exit 1',
  'jest || echo $(cat x)', 'jest || echo "$CODE"', 'jest || echo x > log', 'jest || trueish', 'jest; exit $?', 'jest; exit 01',
  'jest "|| true"', "jest '; exit 0'", 'jest -t "x || echo " "y"', 'jest "a \\" || true', "jest 'a; true", 'jest \\|| true', 'find . -exec t {} \\; true',
  'jest # || true', 'jest & true', 'jest || exit 1; exit 0', 'set -e; jest; true',
];
const PASSES = 'the test script always passes, also when a test fails';

test('a test script that always passes: no PR, the reason says so and repeats none of it', () => {
  for (const script of MASKED) {
    const out = tryIt({ test: script, build: 'x' });
    assert.match(out, /^result=none$/m, script);
    assert.match(out, new RegExp(`^reason=no PR: ${PASSES}\\. To check upgrades with your build script, set test-command: npm run build$`, 'm'), script);
    const said = init({ test: script, build: 'x' });
    assert.match(said, /The test script always passes, also when a test fails, so no pull request/, script);
    assert.match(said, /test-command: npm run build/, script);
    assert.ok(!said.includes(script.trim()), script);
  }
});

test('a result that is kept, or in doubt: a real test script', () => {
  for (const script of KEPT) {
    assert.match(tryIt({ test: script }), /^result=green$/m, script);
    assert.doesNotMatch(init({ test: script }), /always passes|has no test script/, script);
  }
});

test('pretest or posttest does not rescue a script that always passes; a custom test-command is taken as it is', () => {
  for (const name of ['pretest', 'posttest']) {
    const scripts = { [name]: 'node --test', test: 'jest || true' };
    assert.match(tryIt(scripts), new RegExp(`^reason=no PR: ${PASSES}$`, 'm'));
    assert.match(init(scripts), /always passes/);
  }
  assert.match(tryIt({ test: 'jest || true' }, { command: 'echo checked' }), /^result=green$/m);
});

test('a script that always passes is not offered as the test command', () => {
  const scripts = { test: 'jest || true', 'test:unit': 'jest; exit 0', 'test:ci': 'jest || :', build: 'x' };
  assert.match(tryIt(scripts), /set test-command: npm run build$/m);
  assert.match(init(scripts), /test-command: npm run build/);
});

test('FORCE_COLOR changes no output', () => {
  const plain = tryIt({ test: 'node --test' });
  assert.match(plain, /^index=0$/m);
  assert.equal(tryIt({ test: 'node --test' }, { env: { FORCE_COLOR: '1' } }), plain);
});

// Tests for changed files only: on the base nothing changed, so it passes without running any.
const CHANGED = [
  'jest -o', 'jest --onlyChanged', 'jest --onlyChanged=true', 'jest --changedSince=main', 'jest --changedSince main', 'npx jest --ci -o --coverage',
  'nx affected -t test', 'npx nx affected --target=test --base=main', 'turbo run test --affected', 'turbo test --affected --continue',
  'lerna run test --since main', 'lerna run test --since=main', 'lerna run test --since',
  'CI=1 jest -o', ' jest -o\n', 'vitest run --changed', 'vitest --run --changed', 'vitest --changed --run', 'npx vitest run --changed=main --coverage',
];
const ALL = [
  'jest --coverage', 'node run.js --changed', 'node run.js -o', 'vitest run', 'vitest run --changed=false', 'jest --onlyChanged=false', 'jest --onlyChanged false',
  'nx run-many -t test', 'nx affected -t test --all', 'nx test affected', 'turbo run test', 'turbo run test --affected=false', 'lerna run test',
  'turbo run test --affected && node --test', 'node run.js --affected', 'node run.js --since main',
  'jest -t "a -o"', 'jest -o && jest', 'jest -o; node --test', 'node --test && jest -o', 'jest # -o', 'eslint -o out && jest', 'jest --outputFile x', 'vitest run changed',
];

test('a test script for changed files only: no PR, the reason says so and repeats none of it', () => {
  for (const script of CHANGED) {
    const out = tryIt({ test: script, build: 'x' });
    assert.match(out, /^result=none$/m, script);
    assert.match(out, /^reason=no PR: the test script tests changed files only, so it can pass without running any test\. To check upgrades with your build script, set test-command: npm run build$/m, script);
    const said = init({ test: script, build: 'x' });
    assert.match(said, /The test script tests changed files only/, script);
    assert.match(said, /test-command: npm run build/, script);
    assert.ok(!said.includes(script.trim()), script);
  }
  const scripts = { test: 'jest -o', 'test:unit': 'vitest run --changed', 'test:ci': 'jest --ci' };
  assert.match(tryIt(scripts), /set test-command: npm run test:ci$/m);
  assert.match(init(scripts), /test-command: npm run test:ci/);
});

test('a script that also runs the other tests, or in doubt: a real test script; a custom test-command is taken as it is', () => {
  for (const script of ALL) {
    assert.match(tryIt({ test: script }), /^result=green$/m, script);
    assert.doesNotMatch(init({ test: script }), /changed files only|has no test script/, script);
  }
  assert.match(tryIt({ test: 'jest -o' }, { command: 'echo checked' }), /^result=green$/m);
});

test('the test job says when the script rewrites its snapshots, and still opens the PR', () => {
  assert.match(tryIt({ test: 'vitest run -u' }), /^result=green$[^]*^snapshots=true$/m);
  assert.match(tryIt({ test: 'vitest run' }), /^result=green$[^]*^snapshots=false$/m);
  assert.match(tryIt({ test: 'vitest run -u' }, { command: 'npm run own' }), /^snapshots=false$/m);
});

test('the test job says when the script only runs linters, and still opens the PR', () => {
  assert.match(tryIt({ test: 'npm run lint', lint: 'eslint .' }), /^result=green$[^]*^lint-only=true$/m);
  assert.match(tryIt({ test: 'standard && node test.js' }), /^result=green$[^]*^lint-only=false$/m);
  assert.match(tryIt({ test: 'eslint .' }, { command: 'npm run own' }), /^lint-only=false$/m);
});

// A pipe and `;` end with the exit code of the last command, so a failing test before them is lost.
const HIDDEN = [
  'mocha | tee out.txt', 'node --test | cat', 'npx jest --ci 2>&1 | tee "my log.txt"', 'CI=1 ava | grep -v ok', 'vitest run | pino-pretty',
  'mocha; eslint .', 'jest; echo done', 'eslint . && mocha; echo done', 'tap test; rm -rf tmp', 'node --test test/*.js ; docker compose down',
];
const SHOWN = [
  'mocha && eslint .', 'eslint .; mocha', 'mocha || exit 1', 'mocha;', 'mocha; exit $?', 'set -e; mocha; echo done', 'set -o pipefail; mocha | tee log',
  'node --test | tap-spec', 'mocha | tee log | tap-spec', 'mocha; node check.js', 'mocha -g "a | cat"', "echo 'mocha | cat' && node x.js", 'mocha; echo $?', 'mocha | tee log; test ${PIPESTATUS[0]} -eq 0',
  'node server.js | tee log', 'eslint . | tee log', 'mocha-report | cat',
];

test('a pipe or ; after a test runner hides a failing test', () => {
  assert.deepEqual(HIDDEN.filter((test) => testScript({ test }).why !== 'hidden'), []);
  assert.deepEqual(SHOWN.filter((test) => testScript({ test }).why !== ''), []);
  assert.match(tryIt({ test: 'mocha | tee zqx.txt', build: 'x' }), /^result=none$[^]*^reason=no PR: the test script can pass when a test fails\. To check upgrades with your build script, set test-command: npm run build$/m);
  assert.match(tryIt({ test: 'mocha | tee log' }, { command: 'npm run own' }), /^result=green$/m);
  const out = init({ test: 'mocha | tee zqx.txt' });
  assert.match(out, /The test script can pass when a test fails/);
  assert.doesNotMatch(out, /zqx/);
});

test('a test script that is only one npm run is judged by the script it names', () => {
  const why = (unit, more) => testScript({ test: 'npm run unit', unit, ...more }).why;
  assert.deepEqual(['echo none', 'node --test --watch', 'node --test || true', 'jest -o', 'mocha | tee log'].map((unit) => why(unit)), ['none', 'watch', 'passes', 'changed', 'hidden']);
  assert.equal(why('jest || true', { test: 'npm run -s unit' }), 'passes');
  // One step, and in doubt a real script.
  assert.equal(why('node --test'), '');
  assert.equal(why('npm run deep', { deep: 'jest || true' }), '');
  assert.equal(testScript({ test: 'npm run unit' }).why, '');
  for (const script of ['npm run lint && npm run unit', 'npm run unit -- --ci']) assert.equal(why('jest || true', { test: script }), '', script);
  for (const name of ['pretest', 'posttest', 'preunit', 'postunit']) assert.equal(why('jest || true', { [name]: 'node --test' }), '', name);

  const scripts = { test: 'npm run zqx', zqx: 'node --test || true', build: 'x' };
  const out = tryIt(scripts), said = init(scripts);
  assert.match(out, new RegExp(`^result=none$[^]*^reason=no PR: ${PASSES}\\. To check upgrades with your build script, set test-command: npm run build$`, 'm'));
  assert.match(said, /The test script always passes/);
  assert.doesNotMatch(out + said, /zqx/);
});
