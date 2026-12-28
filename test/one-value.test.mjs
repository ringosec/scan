// One unescaped value is one finding, however many pieces of markup stand around it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSame, scan } from '../src/engine.mjs';

async function findingsOf(body) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'one-value-')));
  try {
    writeFileSync(join(dir, 'a.js'), `import { exec } from 'node:child_process';\nexport const a = (req, res, el) => {\n${body}\n};\n`);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    return (await scan(dir)).findings;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const RULE = 'secure-coding/no-improper-sanitization';
const count = async (body, rule = RULE) => (await findingsOf(body)).filter((f) => f.rule === rule).length;

test('a value between two pieces of markup is one finding', async () => {
  assert.equal(await count("res.send('<b>' + req.query.n + '</b>');"), 1);
});

test('a value among three pieces of markup is one finding', async () => {
  assert.equal(await count("res.send('<b>' + req.query.n + '</b><i>' + 1 + '</i>');"), 1);
});

test('a finding of the rule with another message on the line stays', async () => {
  const cwes = (await findingsOf("el.innerHTML = '<b>' + req.query.n + '</b>';")).filter((f) => f.rule === RULE).map((f) => /CWE-\d+/.exec(f.message)[0]);
  assert.deepEqual(cwes.sort(), ['CWE-116', 'CWE-79']);
});

test('two sends on two lines are two findings', async () => {
  assert.equal(await count("res.send('<b>' + req.query.n + '</b>');\nres.send('<b>' + req.query.m + '</b>');"), 2);
});

test('another rule keeps both of its findings on one line', async () => {
  assert.equal(await count('exec("ls " + req.query.p); exec("rm " + req.query.q);', 'node-security/no-shell-injection'), 2);
  const twice = [1, 9].map((column) => ({ ruleId: 'x/y', line: 1, column, message: 'same' }));
  assert.deepEqual(mergeSame(twice), twice);
});
