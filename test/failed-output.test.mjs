// When the tests or npm ci fail and no PR opens, the job summary shows the end of the output, as plain text only.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));

// Runs try.sh with a fake `npm ci` that fails when package.json says "broken". `sets` are package.json contents.
function run({ sets = [], testCommand = 'true', manifest = {}, printed = '' }) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-output-'));
  try {
    const repo = join(dir, 'repo'), summary = join(dir, 'summary');
    const files = sets.map((s) => ({ 'package.json': JSON.stringify(s) }));
    const plan = JSON.stringify({
      group: files[0] ?? {},
      leaveOneOut: files.slice(1).map((f) => ({ includes: ['alpha'], files: f })),
      upgrades: [{ name: 'alpha', to: '1.0.1' }],
    });
    mkdirSync(repo);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\n! grep -q broken package.json || { echo "npm error EWHY"; exit 7; }\n');
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(repo, 'printed'), printed);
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
    return { stdout: done.stdout, said: readFileSync(summary, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const TITLE = '<details><summary>Last lines of the output</summary>';
// The text inside the closed block, without its fence. Fails unless the block is the last thing in the summary.
function shown(said) {
  const found = said.match(/\n<details><summary>Last lines of the output<\/summary>\n\n(`{3,})\n([^]*)\n\1\n\n<\/details>\n$/);
  assert.ok(found, said);
  return { mark: found[1], text: found[2] };
}

test('the tests fail on the base commit: the end of their output is in the summary', () => {
  const { said } = run({ sets: [{}], testCommand: 'seq 1 30; echo "FAIL cart.test.js"; exit 3' });
  assert.match(said, /^ringosec: no PR: the tests fail on the base commit/);
  const lines = shown(said).text.split('\n');
  assert.equal(lines.length, 20);
  assert.equal(lines.at(-1), 'FAIL cart.test.js');
});

test('npm ci fails on the base commit: its output is there', () => {
  assert.match(shown(run({ sets: [{}], manifest: { ci: 'broken' } }).said).text, /npm error EWHY/);
});

test('every set fails: the output of the last one, after the list of what was tried', () => {
  const { said } = run({ sets: [{ up: 'one' }, { up: 'two' }], testCommand: '! grep up package.json || exit 3' });
  assert.match(said, /Tried:[^]*Last lines/);
  assert.match(shown(said).text, /"two"/);
});

test('nothing failed, or nothing ran: exactly the reason, no output', () => {
  const noisy = 'echo LOUD';
  assert.equal(run({ sets: [{ up: 1 }], testCommand: noisy }).said, 'ringosec: tests pass with file set 0\n');
  assert.equal(run({ testCommand: noisy }).said, 'ringosec: no PR: the plan changes no file\n');
  assert.equal(run({ sets: [{}], testCommand: 'npm test' }).said, 'ringosec: no PR: package.json has no test script\n');
  // The full set fails, a smaller one passes: a PR opens, so nothing is shown.
  const { said } = run({ sets: [{ up: 'one' }, { ok: 1 }], testCommand: '! grep up package.json || exit 3' });
  assert.doesNotMatch(said, /Last lines/);
});

test('a test command that fails without a word adds no empty block', () => {
  assert.ok(!run({ sets: [{}], testCommand: 'exit 3' }).said.includes(TITLE));
});

test('hostile output stays text inside its fence and reaches no command', () => {
  const printed = [
    '```', '`````', '</details>', '<img src=x>', '# heading', '[link](https://evil.example)',
    '\x1b[31mred\x1b[0m\x07', '::error::owned', '::warning title=x::owned', 'x'.repeat(10_000),
  ].join('\n');
  const { stdout, said } = run({ sets: [{}], testCommand: 'cat printed; exit 3', printed });
  const { mark, text } = shown(said);
  assert.ok(mark.length > 5, mark);
  assert.ok(!text.split('\n').includes(mark));
  assert.match(text, /^red\s*$/m);
  assert.doesNotMatch(said, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.ok(text.split('\n').every((line) => line.length <= 501));
  // Outside the part where GitHub ignores commands, only our own warning is one.
  const live = stdout.replace(/::stop-commands::(\w+)\n[^]*?\n::\1::/g, '');
  const commands = live.match(/^::.*$/gm);
  assert.equal(commands.length, 1, commands.join('\n'));
  assert.match(commands[0], /^::warning title=ringosec::no PR: the tests fail on the base commit/);
});
