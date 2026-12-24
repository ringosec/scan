// try.sh stops before the job limit and says why, so GitHub does not kill the job with no reason.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Runs try.sh with a time limit in seconds. `testCommand` gets the path of a file where it can list processes it starts.
function run(limit, testCommand, sets) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-deadline-'));
  const pidFile = join(dir, 'pids');
  const pids = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim().split('\n').map(Number) : []);
  try {
    const repo = join(dir, 'repo'), summary = join(dir, 'summary'), files = { 'package.json': '{"upgraded":true}' };
    const plan = JSON.stringify({ group: files, leaveOneOut: Array(sets - 1).fill({ files }) });
    mkdirSync(repo);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(dir, 'plan.json'), plan);
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 30_000 });
    const done = spawnSync('bash', [script], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 50_000,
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
        TEST_COMMAND: testCommand(pidFile),
        RINGOSEC_TRY_SECONDS: String(limit),
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    for (const pid of pids()) assert.equal(alive(pid), false, `process ${pid} is still running`);
    return { said: readFileSync(summary, 'utf8'), output: readFileSync(join(dir, 'output'), 'utf8') };
  } finally {
    for (const pid of pids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}

const hang = (pidFile) => `sleep 40 & echo $! >>'${pidFile}'; wait`;

test('the next set does not fit: stops with the minutes used, the sets tried and what helps', () => {
  const { said, output } = run(30, () => 'if grep -q upgraded package.json; then sleep 18; exit 1; fi', 3);
  assert.match(said, /no PR: out of time after 0 min, 1 of 3 sets of upgrades tried\. A shorter test-command helps/);
  assert.match(output, /^result=none$/m);
});

test('the base run hangs: it is stopped, with a reason', () => {
  const { said, output } = run(3, hang, 2);
  assert.match(said, /no PR: out of time after 0 min, the run on the base commit did not finish\. A shorter test-command helps/);
  assert.match(output, /^result=none$/m);
});

test('an upgrade run hangs: it is stopped, with a reason', () => {
  const { said, output } = run(10, (pidFile) => `if grep -q upgraded package.json; then ${hang(pidFile)}; fi`, 2);
  assert.match(said, /no PR: out of time after 0 min, 0 of 2 sets of upgrades tried\. A shorter test-command helps/);
  assert.match(output, /^result=none$/m);
});
