// `ringosec init --fix` says when the repo's own CI will not run on the weekly PR. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function told(workflows, link) {
  const dir = made[made.push(mkdtempSync(join(tmpdir(), 'init-push-'))) - 1];
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: dir });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  for (const [name, text] of Object.entries(workflows)) writeFileSync(join(dir, '.github/workflows', name), text);
  if (link) symlinkSync(join(dir, 'package.json'), join(dir, '.github/workflows', link));
  const r = spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(readFileSync(join(dir, '.github/workflows/ringosec-fix.yml'), 'utf8'));
  return r.stdout.includes('Your CI does not run on pull requests, so it will not check the weekly fix PR.');
}
const ci = (on, run = 'npm test') => `${on}\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`;

test('tests that run only on push: said, for each way to write on:', () => {
  for (const on of ['on: push', 'on: [push]', 'on:\n  push:\n    branches: [main]']) assert.ok(told({ 'ci.yml': ci(on) }), on);
  assert.ok(told({ 'ci.yml': ci('on: push'), 'ringosec.yml': ci('on: pull_request', 'x') }), 'our own workflow is not their CI');
});

test('a pull_request trigger, no tests, or a file we cannot read: nothing', () => {
  for (const on of ['on: pull_request', 'on: [push, pull_request]', 'on:\n  push:\n  pull_request:', 'on:\n  pull_request_target:']) assert.ok(!told({ 'ci.yml': ci(on) }), on);
  assert.ok(!told({ 'ci.yml': ci('on: push'), 'pr.yml': ci('on: pull_request', 'make check') }), 'another workflow runs on the PR');
  assert.ok(!told({ 'ci.yml': ci('on: push', 'npm run lint') }));
  assert.ok(!told({}));
  assert.ok(!told({ 'ci.yml': ci('on: push') }, 'other.yml'));
});

test('the PR text and the README say it only for CI that runs on pull requests', () => {
  const selection = { upgrades: [], listed: [], warnings: [] };
  assert.match(prBody(selection, { repo: 'o/r' }).body, /If your CI runs on pull requests, it is a second check:\s+click \*\*Approve workflows to run\*\*/);
  assert.match(prBody(selection, { projectUrl: 'https://gitlab.com/o/r' }).body, /Your own CI is a second check:\s+see this merge request's pipelines/);
  assert.match(readFileSync('README.md', 'utf8'), /If your CI runs on pull requests, it waits/);
});
