// The Action checks code only. Next to a lockfile it must say so, or a green run reads as "dependencies are fine".
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const GOOD = { 'a.js': 'export const a = 1;\n' };
const BAD = { 'a.js': 'export const run = (input) => eval(input);\n' };
const NPM = { 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{},"node_modules/lodash":{"version":"4.17.20"}}}' };
const FIX = { '.github/workflows/fix.yml': 'jobs:\n  fix:\n    uses: ringosec/scan/.github/workflows/fix.yml@v1\n' };
const NOTE = /code only.*dependencies were not checked.*`ringosec scan`/;
// Any connection ends the process with its own exit code.
const OFFLINE = "import net from 'node:net'; net.Socket.prototype.connect = () => process.exit(99);\n";

function action(files, failOn = 'none') {
  const base = mkdtempSync(join(tmpdir(), 'deps-note-'));
  try {
    const dir = join(base, 'repo');
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const [summary, output, offline] = ['summary.md', 'output', 'offline.mjs'].map((f) => join(base, f));
    writeFileSync(offline, OFFLINE);
    const { RINGOSEC_MODE, ...rest } = process.env;
    const env = { ...rest, GITHUB_WORKSPACE: dir, INPUT_PATH: '.', 'INPUT_FAIL-ON': failOn, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    const r = spawnSync('node', ['--import', pathToFileURL(offline).href, resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 });
    return {
      status: r.status,
      last: r.stdout.trimEnd().split('\n').at(-1),
      summary: existsSync(summary) ? readFileSync(summary, 'utf8') : null,
      findings: readFileSync(output, 'utf8').match(/^findings=(\d+)$/m)[1],
    };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('a lockfile and 0 findings: the log and the summary say dependencies were not checked', () => {
  const r = action({ ...GOOD, ...NPM });
  assert.equal(r.status, 0);
  assert.equal(r.findings, '0');
  for (const text of [r.last, r.summary]) {
    assert.match(text, NOTE);
    assert.match(text, /`ringosec init --fix`/);
    assert.doesNotMatch(text, /lodash/, 'the Action does not know if there are advisories');
  }
  assert.match(r.summary, /0 findings/);
  assert.doesNotMatch(r.summary, /\| Rule/, 'no empty table');
});

test('a lockfile and 1 finding: the same note, and fail-on still fails', () => {
  const r = action({ ...BAD, ...NPM }, 'finding');
  assert.equal(r.status, 1);
  assert.equal(r.findings, '1');
  assert.match(r.last, NOTE);
  assert.match(r.summary, NOTE);
  assert.equal(r.summary.match(/`ringosec init --fix`/g).length, 1);
});

test('no lockfile: nothing new', () => {
  const r = action(GOOD);
  assert.match(r.last, /^ringosec: 0 finding\(s\) in 1 file\(s\)/);
  assert.equal(r.summary, null);
  assert.doesNotMatch(action(BAD).summary, NOTE);
});

test('init --fix is named only when it would help', () => {
  const lone = { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" };
  for (const files of [{ ...NPM, ...FIX }, lone]) {
    const r = action({ ...GOOD, ...files });
    assert.match(r.last, NOTE);
    assert.doesNotMatch(r.last + r.summary, /init --fix/);
  }
});
