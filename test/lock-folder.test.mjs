// The weekly fix changes the folder named in `path`, or the root that folder is a workspace of. Never another one.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { lockDir, planFix } from '../src/fix/plan.mjs';
import { readProject } from '../src/fix/resolve.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'lock-folder-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const lock = (extra = {}) => ({ lockfileVersion: 3, packages: { '': {}, 'node_modules/minimist': { version: '1.2.0' }, ...extra } });
const member = { 'packages/a': { name: 'a' }, 'node_modules/a': { resolved: 'packages/a', link: true } };

function repo(files) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
const mono = (files = {}, workspaces = ['packages/*']) => repo({
  'package.json': { name: 'root', workspaces }, 'package-lock.json': lock(member), 'packages/a/package.json': { name: 'a' }, ...files,
});
const folder = (dir, path) => readProject(dir, path).prefix;

test('a separate folder with its own yarn.lock is refused, and the root is not planned', async () => {
  const dir = mono({ 'docs/package.json': {}, 'docs/yarn.lock': '' });
  let asked = false;
  await assert.rejects(planFix({ repo: dir, path: 'docs', lookup: async () => { asked = true; return []; } }), /npm only for now, and "docs" has a yarn\.lock/);
  assert.equal(asked, false);
  assert.throws(() => readProject(dir, 'docs'), /no package-lock\.json lockfile at "docs"/);
});

test('a separate folder without a lockfile is refused too', async () => {
  const dir = mono({ 'docs/package.json': {} });
  await assert.rejects(planFix({ repo: dir, path: 'docs', lookup: async () => [] }), /no package-lock\.json/);
});

test('a folder that does not exist is refused by name', async () => {
  const dir = mono({ 'a-file': '' });
  for (const path of ['nope', 'packages/nope', 'a-file', 'a-file/x']) {
    await assert.rejects(planFix({ repo: dir, path, lookup: async () => [] }), { message: `there is no folder "${path}"` });
    assert.throws(() => readProject(dir, path), { message: `there is no folder "${path}"` });
  }
  await assert.rejects(planFix({ repo: dir, path: '../nope', lookup: async () => [] }), /outside the repo/);
});

test('a real workspace uses the root lockfile, in both ways to list workspaces', () => {
  for (const workspaces of [['packages/*'], { packages: ['packages/*'] }]) {
    const dir = mono({}, workspaces);
    for (const path of ['packages/a', './packages/a/', '.']) {
      assert.equal(lockDir(dir, path), lockDir(dir, '.'));
      assert.equal(folder(dir, path), '');
    }
  }
});

test('a folder with its own package-lock.json is used as it is', () => {
  const dir = mono({ 'docs/package.json': {}, 'docs/package-lock.json': lock() });
  assert.equal(lockDir(dir, 'docs'), join(lockDir(dir, '.'), 'docs'));
  assert.equal(folder(dir, 'docs'), 'docs');
});

test('a workspace of a pnpm root is told the weekly fix is npm only', () => {
  const dir = repo({ 'package.json': { workspaces: ['packages/*'] }, 'pnpm-lock.yaml': '', 'packages/a/package.json': {} });
  assert.throws(() => lockDir(dir, 'packages/a'), /npm only for now, and "packages\/a" has a pnpm-lock\.yaml/);
});

test('a root lockfile we cannot read keeps its own reason', async () => {
  const plan = (files) => planFix({ repo: mono(files), path: 'packages/a', lookup: async () => [] });
  await assert.rejects(plan({ 'package-lock.json': { lockfileVersion: 1, dependencies: {} } }), /lockfileVersion 1/);
  await assert.rejects(plan({ 'package-lock.json': '{' }), /package-lock\.json is not valid JSON/);
});
