// GitHub shows at most 10 warnings per step, so the Action also lists every finding in the job summary.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const BAD = 'export const run = (input) => eval(input);\n';
const LOCK = '{"lockfileVersion":3,"packages":{"":{}}}';
const FIX = 'jobs:\n  fix:\n    uses: ringosec/scan/.github/workflows/fix.yml@v1\n';

function action(files, { summary = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-summary-'));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const { GITHUB_STEP_SUMMARY, GITHUB_OUTPUT, RINGOSEC_MODE, ...rest } = process.env;
    const file = join(dir, 'summary.md');
    const env = { ...rest, GITHUB_WORKSPACE: dir, INPUT_PATH: '.', 'INPUT_FAIL-ON': 'none', ...(summary && { GITHUB_STEP_SUMMARY: file }) };
    const stdout = execFileSync('node', [resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 });
    return { stdout, text: existsSync(file) ? readFileSync(file, 'utf8') : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// Table rows with a file and a line, not the header or the counts per rule.
const rows = (text) => text.split('\n').filter((line) => /^\| `.*:\d+` \|/.test(line));

test('12 findings give 12 rows, a total and a count per rule', () => {
  const { text, stdout } = action({ 'a.js': BAD.repeat(12).replace(/run/g, () => `run${n++}`) });
  assert.equal(stdout.match(/^::warning file=/gm).length, 12, 'the annotations stay');
  assert.equal(rows(text).length, 12);
  assert.match(text, /12 findings/);
  assert.match(text, /^\| `[\w/-]+` \| 12 \|$/m);
  assert.match(rows(text)[11], /`a\.js:12`/);
  assert.doesNotMatch(text, /init --fix/, 'no lockfile, so no weekly fix to offer');
});
let n = 0;

test('a file name from the repo stays text', () => {
  const { text } = action({ 'x|<script>alert(1)<!--.js': BAD });
  const [row, ...more] = rows(text);
  assert.equal(more.length, 0);
  assert.equal(row.match(/\|/g).length, 4, `three cells: ${row}`);
  // Everything from the repo is inside a code span, where GitHub renders no HTML.
  assert.doesNotMatch(row.replace(/`[^`]*`/g, ''), /[<>]/);
  assert.doesNotMatch(text, /<!--/);
});

test('no variable, or no finding: nothing is written', () => {
  assert.equal(action({ 'a.js': BAD }, { summary: false }).text, null);
  assert.equal(action({ 'a.js': 'export const a = 1;\n', 'package-lock.json': LOCK }).text, null);
});

test('the weekly fix is named once, and only where it is not set up', () => {
  assert.equal(action({ 'a.js': BAD, 'package-lock.json': LOCK }).text.match(/`ringosec init --fix`/g).length, 1);
  assert.doesNotMatch(action({ 'a.js': BAD, 'package-lock.json': LOCK, '.github/workflows/up.yaml': FIX }).text, /init --fix/);
});

test('a table over the size limit says how many findings it left out', async () => {
  const { scanSummary } = await import('../src/summary.mjs');
  const findings = Array.from({ length: 9000 }, (_, i) => ({ file: `${'é'.repeat(90)}.js`, line: i + 1, rule: 'r', message: 'm'.repeat(300) }));
  const text = scanSummary(findings, false);
  assert.ok(Buffer.byteLength(text) < 1024 * 1024);
  const left = Number(/(\d+) more/.exec(text)[1]);
  assert.equal(rows(text).length + left, 9000);
});
