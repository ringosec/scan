// `ringosec init --fix` says up front when a repo cannot get a fix PR. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const FIX = '.github/workflows/ringosec-fix.yml';
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': {} } });
const PKG = JSON.stringify({ scripts: { test: 'node --test' } });

function initFix(files) {
  const dir = mkdtempSync(join(tmpdir(), 'init-check-'));
  made.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
    if (name.includes('/')) execFileSync('git', ['add', '--', name], { cwd: dir });
  }
  return { dir, ...spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' }) };
}

for (const [name, files, why] of [
  ['pnpm', { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" }, /pnpm-lock\.yaml/],
  ['Yarn', { 'yarn.lock': '' }, /yarn\.lock/],
  ['no lockfile', {}, /no package-lock\.json/],
  ['npm-shrinkwrap.json', { 'npm-shrinkwrap.json': LOCK }, /npm-shrinkwrap\.json is not supported/],
  ['lockfileVersion 1', { 'package-lock.json': '{"lockfileVersion":1}' }, /lockfileVersion 1 is not supported/],
]) {
  test(`init --fix with ${name}: one line, exit 2, no file`, () => {
    const r = initFix({ 'package.json': PKG, ...files });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, why);
    assert.match(r.stdout, /No file was written/);
    assert.equal(r.stdout.trim().split('\n').length, 1, r.stdout);
    assert.ok(!existsSync(join(r.dir, '.github')));
  });
}

const RELOCKS = /To go on, run `npm install --package-lock-only` next to package\.json, commit package-lock\.json, then `ringosec init --fix` again\./;

test('init --fix with no lockfile names the next step', () => {
  for (const pkg of [PKG, JSON.stringify({ packageManager: 'npm@11.6.2' })]) {
    const r = initFix({ 'package.json': pkg });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, RELOCKS);
  }
});

for (const [name, files] of [
  ['a pnpm lockfile', { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" }],
  ['a Yarn lockfile', { 'yarn.lock': '' }],
  ['a Bun lockfile', { 'bun.lock': '{}' }],
  ['a binary Bun lockfile', { 'bun.lockb': '' }],
  ['an npm-shrinkwrap.json', { 'npm-shrinkwrap.json': LOCK }],
  ['another package manager named', { 'package.json': JSON.stringify({ packageManager: 'pnpm@10.0.0' }) }],
  ['a lockfile git ignores', { '.gitignore': 'package-lock.json\n' }],
  ['a lockfile in a subfolder', { 'web/package.json': PKG, 'web/package-lock.json': LOCK }],
  ['a pnpm lockfile in a subfolder', { 'web/package.json': PKG, 'web/pnpm-lock.yaml': "lockfileVersion: '9.0'\n" }],
]) {
  test(`init --fix with ${name}: no advice to make a package-lock.json`, () => {
    const r = initFix({ 'package.json': PKG, ...files });
    assert.equal(r.status, 2, r.stdout);
    assert.doesNotMatch(r.stdout, /--package-lock-only/);
    assert.ok(!existsSync(join(r.dir, '.github')));
  });
}

test('init --fix in a workspace folder: no advice to make a second lockfile', () => {
  const { dir } = initFix({ 'package.json': '{"workspaces":["packages/*"]}', 'package-lock.json': LOCK, 'packages/a/package.json': PKG });
  const r = spawnSync(process.execPath, [CLI, 'init', '--fix', join(dir, 'packages/a')], { encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stdout, /No file was written/);
  assert.doesNotMatch(r.stdout, /--package-lock-only/);
});

test('init --fix with no test script: writes the file and says test-command must be set', () => {
  for (const pkg of ['{}', JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } })]) {
    const r = initFix({ 'package.json': pkg, 'package-lock.json': LOCK });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(r.dir, FIX)));
    assert.match(r.stdout, /no test script.*Set test-command/);
  }
});

test('init --fix in a good repo: writes the file with no warning', () => {
  const r = initFix({ 'package.json': PKG, 'package-lock.json': LOCK });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(r.dir, FIX)));
  assert.doesNotMatch(r.stdout, /no test script|No file was written/);
});

test('init --fix with no test script names a command the repo already has', () => {
  for (const [scripts, line] of [
    [{ build: 'x' }, 'test-command: npm run build'],
    [{ typecheck: 'x', build: 'x' }, 'test-command: npm run build'],
    [{ check: 'x', typecheck: 'x' }, 'test-command: npm run typecheck'],
    [{ check: 'x', test: 'echo "Error: no test specified" && exit 1' }, 'test-command: npm run check'],
  ]) {
    const r = initFix({ 'package.json': JSON.stringify({ scripts }), 'package-lock.json': LOCK });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`\n  ${line}\n`), r.stdout);
    assert.match(r.stdout, /only proves that this command still passes, not that the project works/);
    assert.doesNotMatch(readFileSync(join(r.dir, FIX), 'utf8'), /^\s*test-command:/m);
  }
});

test('init --fix prefers the project\'s own test script under another name, and does not call it a weak check', () => {
  for (const [scripts, line] of [
    [{ build: 'x', 'test:unit': 'x' }, 'test-command: npm run test:unit'],
    [{ 'test:ci': 'x', 'test:unit': 'x' }, 'test-command: npm run test:unit'],
    [{ typecheck: 'x', 'test:ci': 'x' }, 'test-command: npm run test:ci'],
  ]) {
    const r = initFix({ 'package.json': JSON.stringify({ scripts }), 'package-lock.json': LOCK });
    assert.ok(r.stdout.includes(`\n  ${line}\n`), r.stdout);
    assert.doesNotMatch(r.stdout, /only proves/);
  }
  const r = initFix({ 'package.json': JSON.stringify({ scripts: { 'test:unit': 'echo later', build: 'x' } }), 'package-lock.json': LOCK });
  assert.ok(r.stdout.includes('\n  test-command: npm run build\n'), r.stdout);
});

// Watch mode never ends; the second list must never be stopped.
const WATCHES = ['node --test --watch', 'node --watch --test test/', 'npx jest --watchAll', 'jest src --watch', 'NODE_ENV=test jest --watch --silent', 'npm run build && node --test --watch', 'mocha --watch', 'npx mocha test --watch --exit', 'vitest --watch', 'vitest src --watch', 'vitest watch', 'vitest dev', 'NODE_ENV=test npx vitest watch src'];
const ENDS = ['node --test', 'mocha', 'mocha --watch=false', 'mocha --watch-files src', 'mocha watch', 'ava', 'ava --watch', 'vitest', 'vitest run', 'vitest --ui', 'vitest --watch=false', 'vitest watch --run', 'vitest run --watch', 'vitest run watch', 'vitest --config watch', 'vitest watch & node --test', 'jest --watch=false', 'jest --watchAll=false', 'jest --watchAll --watchAll=false', 'node build.js --watch', 'jest --watchman=false', 'jest --watchPathIgnorePatterns x', 'echo --watch && node --test', 'node --watch server.js & node --test', 'ng test', 'react-scripts test'];

test('init --fix says when the test script never ends, and only then', () => {
  const warned = (test, more) => initFix({ 'package.json': JSON.stringify({ scripts: { test, ...more } }), 'package-lock.json': LOCK }).stdout;
  for (const s of WATCHES) assert.match(warned(s), /runs in watch mode, so it never ends.*Set test-command/, s);
  for (const s of ENDS) assert.doesNotMatch(warned(s), /watch mode|no test script/, s);
  assert.ok(warned(WATCHES[0], { 'test:unit': WATCHES[0], 'test:ci': 'node --test' }).includes('\n  test-command: npm run test:ci\n'));
});

test('init --fix names no command when there is none, or when there are tests', () => {
  for (const scripts of [{}, { build: '' }, { build: 1 }, { 'build:evil`x`': 'x', lint: 'x' }]) {
    const r = initFix({ 'package.json': JSON.stringify({ scripts }), 'package-lock.json': LOCK });
    assert.match(r.stdout, /no test script.*Set test-command/);
    assert.doesNotMatch(r.stdout, /npm run|evil/);
  }
  const r = initFix({ 'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'x' } }), 'package-lock.json': LOCK });
  assert.doesNotMatch(r.stdout, /npm run/);
});
