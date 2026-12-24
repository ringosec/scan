// When the weekly fix opens no PR, the run page shows one warning and the summary lists what was tried.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));

// Runs try.sh. The fake `npm ci` fails when package.json says so; set n is { ci, with: names }.
function run({ names = [], sets = [], testCommand = 'true', manifest = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-visible-'));
  try {
    const repo = join(dir, 'repo'), summary = join(dir, 'summary');
    const files = sets.map(({ ci = 'ok' }) => ({ 'package.json': JSON.stringify({ upgraded: true, ci }) }));
    const plan = JSON.stringify({
      group: files[0] ?? {},
      leaveOneOut: sets.slice(1).map((s, i) => ({ includes: s.with, files: files[i + 1] })),
      upgrades: names.map((name) => ({ name, to: '1.0.1' })),
    });
    mkdirSync(repo);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\n! grep -q broken package.json || exit 7\n');
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest));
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
        TEST_COMMAND: testCommand,
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    return { warnings: done.stdout.match(/^::warning.*$/gm) ?? [], stdout: done.stdout, said: readFileSync(summary, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const failsUpgraded = '! grep -q upgraded package.json || exit 3';

test('every set fails: one warning, and a list with the upgrades, what failed and the exit code', () => {
  const { warnings, said } = run({
    names: ['alpha', '@scope/beta'],
    sets: [{}, { with: ['alpha'], ci: 'broken' }, { with: ['@scope/beta'] }],
    testCommand: failsUpgraded,
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^::warning title=ringosec::no PR: the tests fail with every candidate set/);
  assert.match(said, /^- `alpha@1\.0\.1`, `@scope\/beta@1\.0\.1`: tests failed \(exit 3\)$/m);
  assert.match(said, /^- `alpha@1\.0\.1`: npm ci failed \(exit 7\)$/m);
  assert.match(said, /^- `@scope\/beta@1\.0\.1`: tests failed \(exit 3\)$/m);
});

test('what the repo owner can act on gives one warning', () => {
  for (const [input, reason] of [
    [{ testCommand: 'exit 3' }, /tests fail on the base commit/],
    [{ manifest: { ci: 'broken' } }, /npm ci fails on the base commit/],
    [{ testCommand: 'npm test' }, /no test script/],
  ]) {
    const { warnings } = run({ names: ['alpha'], sets: [{}], ...input });
    assert.equal(warnings.length, 1, String(reason));
    assert.match(warnings[0], reason);
  }
});

test('nothing to fix, or a set that passes: no warning and no list', () => {
  for (const input of [{}, { names: ['alpha'], sets: [{}] }]) {
    const { warnings, said } = run(input);
    assert.deepEqual(warnings, []);
    assert.doesNotMatch(said, /^- /m);
  }
});

test('a hostile package name is no command and no markup', () => {
  const { warnings, stdout, said } = run({ names: ['x\n::error::owned`<b>'], sets: [{}], testCommand: failsUpgraded });
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(stdout + said, /::error::|<b>/);
  assert.match(said, /^- `x[^`\n]*owned[^`\n]*`: tests failed \(exit 3\)$/m);
});
