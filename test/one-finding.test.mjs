// Two rules that report the same mistake give one finding; two mistakes on one line stay two.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../src/engine.mjs';

const { mergeSame, scan } = engine;
const HEAD = "import { exec, execFile, spawn, spawnSync } from 'node:child_process';\nimport fs from 'node:fs';\n";
async function rulesOf(line) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'one-finding-')));
  try {
    writeFileSync(join(dir, 'a.js'), `${HEAD}${line}\n`);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const r = await scan(dir);
    assert.equal(Object.values(r.byRule).reduce((a, b) => a + b, 0), r.findings.length);
    return r.findings.map((f) => f.rule).sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a shell command built from a request is one finding, with the message that explains the fix', async () => {
  assert.deepEqual(await rulesOf('export const a = (req) => { exec("ls " + req.query.p); };'), ['node-security/no-shell-injection']);
});

test('a file read from a request keeps the path and the size finding', async () => {
  assert.deepEqual(await rulesOf('export const a = (req, res) => { res.send(fs.readFileSync(req.query.f)); };'),
    ['node-security/detect-non-literal-fs-filename', 'secure-coding/no-unlimited-resource-allocation']);
});

test('two exec calls on one line stay two findings', async () => {
  assert.deepEqual(await rulesOf('export const a = (req) => { exec("ls " + req.query.p); exec("rm " + req.query.q); };'),
    ['node-security/no-shell-injection', 'node-security/no-shell-injection']);
});

test('a finding without a partner stays', async () => {
  assert.deepEqual(await rulesOf('export const a = (req) => { eval(req.query.x); };'), ['node-security/detect-eval-with-expression']);
});

const DYNAMIC = 'node-security/no-dynamic-command-string';
for (const [name, call] of [
  ['spawn sh', "spawn('sh', ['-c', `ls ${req.query.d}`]);"],
  ['spawnSync bash', "spawnSync('bash', ['-c', 'ls ' + req.query.d]);"],
  ['execFile sh', "execFile('sh', ['-c', `ls ${req.query.d}`]);"],
]) test(`${name} with a built command is one finding, the one that says to leave out the shell`, async () => {
  assert.deepEqual(await rulesOf(`export const a = (req) => { ${call} };`), [DYNAMIC]);
});

test('two shell calls on one line stay two findings', async () => {
  assert.deepEqual(await rulesOf("export const a = (req) => { spawn('sh', ['-c', `ls ${req.query.d}`]); spawn('sh', ['-c', `rm ${req.query.e}`]); };"), [DYNAMIC, DYNAMIC]);
});

test('a program run without a shell keeps its finding', async () => {
  assert.deepEqual(await rulesOf("export const a = (req) => { spawn('ls', [req.query.d]); };"), ['node-security/detect-child-process']);
});

const at = (ruleId, column, endColumn, message = '🔒 CWE-78 | x', line = 1) => ({ ruleId, line, column, endLine: line, endColumn, message });
const SHELL = 'node-security/no-shell-injection', CHILD = 'node-security/detect-child-process';
test('only one certain pair is merged', () => {
  assert.equal(mergeSame([at(CHILD, 1, 30), at(SHELL, 6, 29)]).length, 1);
  // One call inside the other: which belongs to which is not certain.
  assert.equal(mergeSame([at(CHILD, 1, 40), at(SHELL, 6, 39), at(CHILD, 15, 35)]).length, 3);
  assert.equal(mergeSame([at(CHILD, 1, 30), at(SHELL, 6, 29, '🔒 CWE-22 | x')]).length, 2);
  assert.equal(mergeSame([at(CHILD, 1, 30, 'no number'), at(SHELL, 6, 29, 'no number')]).length, 2);
  assert.equal(mergeSame([at(CHILD, 1, 30), at(SHELL, 6, 29, undefined, 2)]).length, 2);
  assert.equal(mergeSame([at(CHILD, 1, 10), at(SHELL, 10, 20)]).length, 2);
  assert.equal(mergeSame([at(CHILD, 1, 30), at(CHILD, 1, 30)]).length, 2);
  assert.equal(mergeSame([at('a/one', 1, 30), at('b/two', 1, 30)]).length, 2);
  // Only this pair is merged across two CWE numbers, and only when the code overlaps.
  assert.deepEqual(mergeSame([at(CHILD, 1, 30), at(DYNAMIC, 6, 29, '🔒 CWE-77 | x')]).map((m) => m.ruleId), [DYNAMIC]);
  assert.equal(mergeSame([at(CHILD, 1, 10), at(DYNAMIC, 10, 20, '🔒 CWE-77 | x')]).length, 2);
  assert.equal(mergeSame([at(CHILD, 1, 40), at(DYNAMIC, 6, 39, '🔒 CWE-77 | x'), at(CHILD, 15, 35)]).length, 3);
  assert.equal(mergeSame([at(SHELL, 1, 30), at(DYNAMIC, 6, 29, '🔒 CWE-77 | x')]).length, 2);
});
