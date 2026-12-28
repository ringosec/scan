// A test script of only linters or type checks: the PR still opens, but it and `init --fix` say what that proves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { lintOnly } from '../src/fix/test-script.mjs';
import { prBody } from '../src/fix/body.mjs';

const LINT = [
  'eslint .', 'npx eslint "src/**/*.{js,ts}" --max-warnings 0', 'standard', 'xo --quiet', 'biome check .', 'npx biome lint',
  'prettier --check .', 'prettier . -c', 'tsc --noEmit', 'npx tsc -p . --noEmit', 'eslint . && prettier --check . && tsc --noEmit',
];
const REAL = [
  'standard && node test.js', 'jest', 'node --test', 'eslint . ; node test.js', 'eslint . & node test.js', 'eslint . | tee log',
  'eslint . || node test.js', 'eslint .\nnode test.js', 'eslint $(node test.js)', 'eslint `node test.js`', 'tsc', 'tsc && node dist/test.js',
  'tsc --noEmit false', 'prettier --write .', 'biome ci', 'eslint-test', 'standard-version', 'npm run lint && node test.js', '', 'eslint . &&',
];

test('only linters and type checks are recognized; in doubt it is a real test script', () => {
  for (const s of LINT) assert.equal(lintOnly({ test: s }), true, s);
  for (const s of REAL) assert.equal(lintOnly({ test: s }), false, s);
  for (const s of [undefined, null, {}, { test: null }, { test: 1 }, { test: ['eslint .'] }]) assert.equal(lintOnly(s), false);
});

test('each part joined by && may be one npm run away, and plain NAME=value words may come before a linter', () => {
  const only = (script, more) => lintOnly({ test: script, lint: 'eslint .', types: 'tsc --noEmit', deep: 'npm run lint', ...more });
  for (const s of ['npm run lint && npm run types', 'npm run -s lint && tsc --noEmit', 'cross-env CI=1 eslint .', 'CI=1 npx eslint .', 'npx cross-env A=b C= standard']) assert.equal(only(s), true, s);
  for (const s of ['npm run lint && node --test', 'npm run lint && npm run deep', 'npm run lint && npm run nope', 'npm run lint; npm run types', 'npm run test', 'vitest run',
    'cross-env CI=1 node test.js', 'NODE_OPTIONS=--import=./test.mjs eslint .', 'A=$(node test.js) eslint .']) assert.equal(only(s), false, s);
  for (const name of ['pretest', 'posttest', 'pretypes', 'posttypes']) assert.equal(only('npm run lint && npm run types', { [name]: 'node test.js' }), false, name);
});

test('one npm run step is followed, not two, and pre and post scripts make it a real one', () => {
  assert.equal(lintOnly({ test: 'npm run lint', lint: 'eslint .' }), true);
  assert.equal(lintOnly({ test: 'npm run lint', lint: 'npm run js', js: 'eslint .' }), false);
  assert.equal(lintOnly({ test: 'npm run lint' }), false);
  assert.equal(lintOnly({ test: 'npm run constructor' }), false);
  for (const name of ['pretest', 'posttest', 'prelint', 'postlint']) {
    assert.equal(lintOnly({ test: 'npm run lint', lint: 'eslint .', [name]: 'node test.js' }), false, name);
  }
});

function init(scripts, ci) {
  const repo = mkdtempSync(join(tmpdir(), 'ringosec-lint-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 60_000 });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: repo, timeout: 60_000 });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts }));
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
    if (ci) {
      mkdirSync(join(repo, '.github/workflows'), { recursive: true });
      writeFileSync(join(repo, '.github/workflows/ci.yml'), `on: pull_request\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: ${ci}\n`);
    }
    const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', repo], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  } finally { rmSync(repo, { recursive: true, force: true }); }
}
const PROVES = /only proves that this command still passes, not that the project works/g;
const count = (text) => (text.match(PROVES) ?? []).length;

test('init says once what a linter proves, and never prints the script', () => {
  const plain = init({ test: 'eslint secretdir' });
  assert.equal(count(plain), 1);
  assert.match(plain, /Set test-command under `with:`/);
  assert.doesNotMatch(plain, /secretdir/);
  assert.match(init({ test: 'npm run lint', lint: 'eslint .', 'test:unit': 'node --test' }), /^ {2}test-command: npm run test:unit$/m);
});

test('init adds no second hint when it names the test command CI runs', () => {
  const out = init({ test: 'eslint .', 'test:unit': 'node --test' }, 'npm run test:unit');
  assert.equal(out.match(/^ {2}test-command: npm run test:unit$/gm)?.length, 1);
  assert.equal(count(out), 0);
});

test('init says nothing about a real test script', () => {
  for (const s of ['standard && node test.js', 'jest']) assert.equal(count(init({ test: s })), 0, s);
});

const selection = { upgrades: [{ name: 'a', from: ['1.0.0'], to: '1.0.1', advisories: [{ id: 'GHSA-aaaa-bbbb-cccc', severity: 'high' }], severity: 'high', why: 'x', verdict: 'fixed', before: [], remaining: [], open: [], along: [] }], listed: [], warnings: [] };
test('the PR says what a linter proves, and only then', () => {
  const says = /only runs a linter or a type check/;
  assert.match(prBody(selection, { lintOnly: true }).body, says);
  assert.doesNotMatch(prBody(selection, {}).body, says);
});

test('the answer travels from the test job to the PR', () => {
  const read = (file) => readFileSync(file, 'utf8');
  assert.match(read('try/try.sh'), /\\nlint-only=%s\\n/);
  assert.match(read('try/action.yml'), /lint-only:\n(?: {4}.*\n)*? {4}value: \$\{\{ steps\.try\.outputs\.lint-only \}\}/);
  const flow = read('.github/workflows/fix.yml');
  assert.match(flow, /^ {6}lint-only: \$\{\{ steps\.try\.outputs\.lint-only \}\}$/m);
  assert.match(flow, /^ {10}RINGOSEC_LINT_ONLY: \$\{\{ needs\.try\.outputs\.lint-only \}\}$/m);
});
