// `ringosec init --fix` says up front when a repo cannot get a fix PR. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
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
