// changed-only: a pull request scans the files it changes. When git cannot tell which, everything is scanned.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const EVAL = 'export const run = (x) => eval(x);\n';

/** main has old.mjs; the branch adds new.mjs and app/new.mjs and deletes gone.mjs; HEAD is GitHub's merge commit. */
function pullRequest(t, branch = { 'new.mjs': EVAL, 'app/new.mjs': EVAL }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-changed-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000 }).trim();
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); }
    git('add', '-A'); git('commit', '-qm', 'x');
  };
  git('init', '-qb', 'main');
  commit({ 'old.mjs': EVAL, 'gone.mjs': EVAL, 'app/old.mjs': EVAL });
  git('checkout', '-qb', 'topic');
  rmSync(join(dir, 'gone.mjs'));
  commit(branch);
  git('checkout', '-q', 'main');
  commit({ 'later.mjs': EVAL }); // moved on since: not the pull request's
  git('merge', '-q', '--no-ff', '-m', 'merge', 'topic');
  return { dir, git, sha: git('rev-parse', 'HEAD') };
}

function run(dir, env) {
  const output = join(dir, '.git', 'output');
  writeFileSync(output, '');
  const { GITHUB_STEP_SUMMARY: _, ...rest } = process.env;
  const log = execFileSync('node', [resolve('src/index.mjs')], {
    cwd: dir, encoding: 'utf8', timeout: 120_000,
    env: { ...rest, GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: 'pull_request', 'INPUT_CHANGED-ONLY': 'true', INPUT_PATH: '.', ...env },
  });
  assert.match(readFileSync(output, 'utf8'), /^findings=\d+$/m);
  return { log, files: [...log.matchAll(/^::warning file=([^,]+)/gm)].map((m) => m[1]).sort() };
}

const ALL = ['app/new.mjs', 'app/old.mjs', 'later.mjs', 'new.mjs', 'old.mjs'];

test('a pull request scans the files it changes, also in a folder', (t) => {
  const { dir, sha } = pullRequest(t);
  const { log, files } = run(dir, { GITHUB_SHA: sha });
  assert.deepEqual(files, ['app/new.mjs', 'new.mjs']);
  assert.match(log, /in 2 file\(s\) this pull request changes/);
  assert.deepEqual(run(dir, { GITHUB_SHA: sha, INPUT_PATH: 'app' }).files, ['app/new.mjs']);
});

test('a pull request without code to check has no finding and no warning', (t) => {
  const { dir, sha } = pullRequest(t, { 'README.md': 'x\n' });
  assert.doesNotMatch(run(dir, { GITHUB_SHA: sha }).log, /::warning|::error/);
});

test('everything is scanned on a push, and without the input', (t) => {
  const { dir, sha } = pullRequest(t);
  assert.deepEqual(run(dir, { GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'push' }).files, ALL);
  assert.deepEqual(run(dir, { GITHUB_SHA: sha, 'INPUT_CHANGED-ONLY': '' }).files, ALL);
});

test('everything is scanned, and the log says why, when git cannot tell what changed', (t) => {
  const { dir, git, sha } = pullRequest(t);
  const other = run(dir, { GITHUB_SHA: 'f'.repeat(40) }); // the workflow checked out another commit
  assert.deepEqual(other.files, ALL);
  assert.match(other.log, /changed-only: all files were scanned/);
  writeFileSync(join(dir, '.git', 'shallow'), `${sha}\n`); // actions/checkout with its default fetch-depth: 1
  assert.throws(() => git('rev-parse', '--verify', '-q', 'HEAD^1'));
  const shallow = run(dir, { GITHUB_SHA: sha });
  assert.deepEqual(shallow.files, ALL);
  assert.match(shallow.log, /changed-only: all files were scanned.*fetch-depth: 2/);
});
