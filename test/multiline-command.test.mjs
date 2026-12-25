// Every line of test-command must pass, as in a workflow `run:` step: a lint on line 1 that fails opens no PR.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// The shell of the GitLab test job, as the template has it.
const job = /\nringosec-try:\n[\s\S]*?- \*fetch\n {4}- \|\n([\s\S]*?)\n {2}artifacts:/
  .exec(readFileSync(join(root, 'templates/gitlab-fix.yml'), 'utf8'))[1].replace(/^ {6}/gm, '');

// Runs try.sh on a one-set plan, directly or through the GitLab job, and returns what it wrote as outputs.
function run(command, gitlab) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-multiline-'));
  try {
    const repo = join(dir, 'repo'), output = join(dir, 'output');
    const plan = JSON.stringify({ group: { 'package.json': '{"upgraded":true}' }, leaveOneOut: [] });
    const sha = createHash('sha256').update(plan).digest('hex');
    mkdirSync(join(repo, 'ringosec-plan'), { recursive: true });
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(repo, 'ringosec-plan', 'plan.json'), plan);
    writeFileSync(join(repo, 'ringosec-plan', 'plan.sha256'), sha);
    writeFileSync(output, '');
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 30_000 });
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/x.git'], { cwd: repo, timeout: 30_000 });
    const done = spawnSync('bash', gitlab ? ['-eo', 'pipefail', '-c', job] : [join(root, 'try/try.sh')], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 50_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        TMPDIR: dir,
        ...(gitlab
          ? { code: root, RINGOSEC_PATH: '.', RINGOSEC_TEST_COMMAND: command }
          : { GITHUB_OUTPUT: output, PLAN_FILE: join(repo, 'ringosec-plan', 'plan.json'), PLAN_SHA256: sha, TARGET_PATH: '.', TEST_COMMAND: command }),
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    return readFileSync(gitlab ? join(repo, 'ringosec-try', 'output') : output, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [where, gitlab] of [['GitHub', false], ['GitLab', true]]) {
  test(`${where}: a failing first line is not green`, () => assert.match(run('false\ntrue', gitlab), /^result=none$/m));
  test(`${where}: two passing lines are green`, () => assert.match(run('true\ntrue', gitlab), /^result=green$/m));
  test(`${where}: a failing pipe is not green`, () => assert.match(run('false | true', gitlab), /^result=none$/m));
}
