// try.sh says why no PR came: the install and the tests have their own reason.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));

// The summary of a try.sh run where `npm ci` and the test command exit as given.
function reason(ciExit, testCommand) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-reason-'));
  try {
    const repo = join(dir, 'repo'), summary = join(dir, 'summary'), plan = JSON.stringify({ group: {}, leaveOneOut: [] });
    mkdirSync(repo);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/sh\nexit ${ciExit}\n`);
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(dir, 'plan.json'), plan);
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 30_000 });
    const run = spawnSync('bash', [script], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 60_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: join(dir, 'output'),
        GITHUB_STEP_SUMMARY: summary,
        PLAN_FILE: join(dir, 'plan.json'),
        PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
        TARGET_PATH: '.',
        TEST_COMMAND: testCommand,
      },
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return readFileSync(summary, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('npm ci fails on the base commit: private packages and no secrets', () => {
  const said = reason(1, 'true');
  assert.match(said, /npm ci fails on the base commit \(exit 1\)/);
  assert.match(said, /private packages are not reachable.*no secrets/i);
  assert.doesNotMatch(said, /test-command/);
});

test('the tests fail on the base commit: names test-command', () => {
  const said = reason(0, 'exit 3');
  assert.match(said, /tests fail on the base commit \(exit 3\)/);
  assert.match(said, /test-command/);
  assert.doesNotMatch(said, /private/);
});
