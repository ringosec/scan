// A project's tests may read git tags or older commits, so the job that runs them needs the full history. No network.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');
/** The text of one job: from its name to the next line indented the same or less. */
const job = (text, name, indent) => {
  const from = text.indexOf(`\n${indent}${name}:\n`);
  assert.notEqual(from, -1, `no job ${name}`);
  const rest = text.slice(from + 1);
  const end = rest.slice(1).search(new RegExp(`\\n${indent}[\\w.-]+:`));
  return end === -1 ? rest : rest.slice(0, end + 1);
};

test('only the job that runs your tests checks out the full history', () => {
  const fix = read('.github/workflows/fix.yml');
  assert.match(job(fix, 'try', '  '), /actions\/checkout@.*\n +with:\n +persist-credentials: false\n +fetch-depth: 0\n/);
  assert.doesNotMatch(job(fix, 'plan', '  '), /fetch-depth/);
});

test('GitLab: only the job that runs your tests clones the full history', () => {
  const gitlab = read('templates/gitlab-fix.yml');
  assert.match(job(gitlab, 'ringosec-try', ''), /\n {2}variables:\n(?: {4}#.*\n)* {4}GIT_DEPTH: 0\n/);
  assert.doesNotMatch(job(gitlab, 'ringosec-plan', ''), /GIT_DEPTH/);
});

/** try.sh on a clone of a project with two commits and a tag on the first; its test reads that tag. */
function attempt(...clone) {
  const dir = mkdtempSync(join(tmpdir(), 'full-history-'));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, timeout: 30_000, stdio: 'pipe' });
  try {
    const source = join(dir, 'source'), plan = JSON.stringify({ group: { 'package.json': '{"upgraded":true}' }, leaveOneOut: [] });
    mkdirSync(source);
    git(source, 'init', '-q');
    writeFileSync(join(source, 'package.json'), '{}');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'one');
    git(source, 'tag', 'v1.0.0');
    git(source, 'commit', '-qm', 'two', '--allow-empty');
    git(dir, 'clone', '-q', ...clone, `file://${source}`, 'repo');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(dir, 'plan.json'), plan);
    const done = spawnSync('bash', [join(root, 'try/try.sh')], {
      cwd: join(dir, 'repo'), encoding: 'utf8', timeout: 50_000, killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir,
        GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
        TARGET_PATH: '.', TEST_COMMAND: 'git describe --tags',
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    return readFileSync(join(dir, 'output'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a test that reads a git tag passes with the full history and fails with one commit', () => {
  assert.match(attempt(), /^result=green$/m);
  assert.doesNotMatch(attempt('--depth=1'), /^result=green$/m);
});
