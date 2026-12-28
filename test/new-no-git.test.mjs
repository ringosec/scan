// `ringosec new` without --base says what is really missing: a repository, a commit, or the name of a branch.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

let dir;
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
// GIT_CEILING_DIRECTORIES: a repository above the temporary folder must not count.
const run = () => spawnSync('node', [resolve('src/cli.mjs'), 'new'], { cwd: dir, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', GIT_CEILING_DIRECTORIES: tmpdir() } });
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ringosec-no-git-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('outside git it says that this is no repository', () => {
  const { status, stderr } = run();
  assert.equal(status, 2);
  assert.match(stderr, /not a git repository/);
  assert.doesNotMatch(stderr, /default branch|--base/);
});

test('without a commit it says so', () => {
  git('init', '-q');
  const { status, stderr } = run();
  assert.equal(status, 2);
  assert.match(stderr, /there is no commit yet/);
  assert.doesNotMatch(stderr, /default branch|--base/);
});

test('with a commit and no origin it still asks for --base', () => {
  git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'x');
  const { status, stderr } = run();
  assert.equal(status, 2);
  assert.match(stderr, /default branch of origin.*--base origin\/main/);
});
