// GitHub shows at most 10 warnings per step, so what was not checked comes before the findings, and the summary names it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const BROKEN = 'export const a = 1;\nconst = ;\n';
const BAD = Array.from({ length: 12 }, (_, i) => `export const run${i} = (input) => eval(input);\n`).join('');
// No known input crashes a bundled rule, so make one: rules lowercase identifier names.
const boom = `data:text/javascript,const l = String.prototype.toLowerCase;
String.prototype.toLowerCase = function () { if (String(this) === 'boomPassword') throw new Error('boom'); return l.call(this); };`;
const CRASH = 'const boomPassword = 1;\nexport default boomPassword;\n';

function action(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-first-'));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const file = join(dir, 'summary.md');
    const r = spawnSync(process.execPath, ['--import', boom, resolve('src/index.mjs')], {
      encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, GITHUB_WORKSPACE: dir, GITHUB_STEP_SUMMARY: file },
    });
    assert.equal(r.status, 0, r.stderr);
    return { log: r.stdout, warnings: r.stdout.match(/^::warning .*$/gm) ?? [], text: existsSync(file) ? readFileSync(file, 'utf8') : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('with 12 findings, what was not checked is warned about first and named in the summary', () => {
  const { warnings, text } = action({ 'a.js': BAD, 'broken.js': BROKEN, 'crash.js': CRASH, 'view.vue': '<template></template>\n' });
  const firstFinding = warnings.findIndex((w) => w.includes('file=a.js'));
  assert.match(warnings[0], /1 file\(s\) could not be parsed and were not checked/);
  assert.match(warnings[1], /1 file\(s\) crashed a rule and were not checked/);
  const before = warnings.slice(0, firstFinding).join('\n');
  assert.match(before, /1 \.vue file was not checked/);
  assert.match(before, /file=broken\.js,line=2,/);
  assert.equal(warnings.length - firstFinding, 12);
  const top = text.split('| Rule |')[0];
  assert.match(top, /1 file\(s\) could not be parsed and were not checked: `broken\.js:2`/);
  assert.match(top, /1 file\(s\) crashed a rule and were not checked: `crash\.js`/);
});

test('a broken file and no findings still writes a summary', () => {
  assert.match(action({ 'broken.js': BROKEN }).text, /^### ringosec: 0 findings\n[\s\S]*`broken\.js:2`/);
});

test('a crashed rule and no findings shows in the log and the summary', () => {
  const { warnings, text } = action({ 'crash.js': CRASH, 'fine.js': 'export const a = 1;\n' });
  assert.match(warnings.join('\n'), /1 file\(s\) crashed a rule/);
  assert.match(text, /crashed a rule and were not checked: `crash\.js`/);
});

test('of 12 broken files the summary names 10 and counts the other 2', () => {
  const { text } = action(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`b${10 + i}.js`, BROKEN])));
  assert.equal(text.match(/`b\d+\.js:2`/g).length, 10);
  assert.match(text, /and 2 more/);
});

test('a clean repo says nothing about unchecked files', () => {
  const { log, text } = action({ 'fine.js': 'export const a = 1;\n' });
  assert.match(log, /^(MCP rules skipped: .*\n)?ringosec: 0 finding\(s\) in 1 file\(s\), \d+ ms\n$/);
  assert.equal(text, null);
});
