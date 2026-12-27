// A runner that finds no test can still exit 0. That proves nothing about an upgrade, so there is no PR.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));

// The reason try.sh gives when the test command prints `output` and exits 0.
function reason(output) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-no-tests-'));
  try {
    const repo = join(dir, 'repo'), plan = JSON.stringify({ group: { 'package.json': '{"upgraded":true}' }, leaveOneOut: [] });
    for (const folder of ['repo', 'bin']) mkdirSync(join(dir, folder));
    writeFileSync(join(dir, 'output.txt'), `${output}\n`);
    writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\necho "added 12 packages, and audited 13 packages in 2s"\n');
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(dir, 'plan.json'), plan);
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 60_000 });
    const done = spawnSync('bash', [script], {
      cwd: repo, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'),
        PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'), TARGET_PATH: '.',
        TEST_COMMAND: `cat '${join(dir, 'output.txt')}'`,
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    return readFileSync(join(dir, 'output'), 'utf8').match(/^reason=(.*)$/m)[1];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NONE = 'no PR: the test command says it ran no tests, so it cannot check an upgrade. Set test-command to the command that runs your tests';
// As Node 20, 22 and 24 and Vitest 3.2.7 print them.
const SPEC = 'ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 5.1';
const TAP = 'TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 5.1';

test('a runner that says it found no test gives no PR', () => {
  for (const output of [
    SPEC, TAP, `${SPEC}\n${SPEC}`, `\u001b[34m${SPEC.replaceAll('\n', '\u001b[39m\n\u001b[34m')}\u001b[39m`,
    'No test files found, exiting with code 0', 'No tests found, exiting with code 0', 'web:test: ℹ tests 0',
  ]) assert.equal(reason(output), NONE, output);
});

test('one empty workspace next to one with tests is a normal run', () => {
  for (const other of ['ℹ tests 3\nℹ pass 3', '# tests 3\n# pass 3', 'ok 1 - adds', ' Tests  3 passed (3)', '  5 passing (12ms)', '✔ adds (0.4ms)']) {
    for (const output of [`${SPEC}\n${other}`, `${other}\nNo test files found, exiting with code 0`]) assert.equal(reason(output), 'tests pass with file set 0', output);
  }
});

test('a test that prints such a line itself, or a command that says nothing about tests, is a normal run', () => {
  for (const output of ['ℹ tests 0\n✔ prints the summary (1ms)\nℹ tests 1\nℹ pass 1', '', 'all good', 'ℹ tests 10\nℹ pass 10', 'the page shows # tests 0 of 4']) {
    assert.equal(reason(output), 'tests pass with file set 0', output);
  }
});
