// A string run as code: the finding says what that means and gives a fix that fits every such call.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan } from '../src/engine.mjs';
import { plainFinding } from '../src/message.mjs';

const RULE = 'node-security/detect-eval-with-expression';
const TEXT = 'This call runs a string as code: whoever controls the string controls this program\n'
  + '   Fix: Remove it. Read data with JSON.parse(), and a property with obj[key] | CWE-95 | https://owasp.org/www-community/attacks/Code_Injection';

test('eval() and new Function() get one text that fits, on the same lines; vm keeps its own', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ringo-eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.js'), [
    "const vm = require('vm');",
    'exports.a = (req) => eval(req.body.code);',
    "exports.b = (req) => eval('1+' + req.query.n);",
    'exports.c = (req) => new Function(req.body.f)();',
    'exports.d = (code) => eval(code);',
    "exports.e = (o, k) => eval('o.' + k);",
    'exports.f = (x) => vm.runInNewContext(x);',
  ].join('\n'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  const found = (await scan(dir)).findings.filter((f) => f.rule === RULE);
  assert.deepEqual(found.map((f) => f.line), [2, 3, 4, 5, 6, 7]);
  for (const f of found.slice(0, 5)) assert.equal(f.message, TEXT, `line ${f.line}`);
  assert.match(found[5].message, /^vm\.runInNewContext\(\) compiles and runs [\s\S]* \| CWE-94 \| /);
});

test('only this rule and only a message we know is changed', () => {
  const known = '🔒 CWE-95 OWASP:A05-Injection CVSS:9.8 | eval() usage poses severe security risk | CRITICAL [SOC2]\n   Fix: Remove eval() entirely | https://e.com/1';
  assert.match(plainFinding(known, RULE), /^This call runs a string as code/);
  assert.match(plainFinding(known, 'other/rule'), /^eval\(\) usage poses/);
  for (const m of ['eval() in a new shape', 'eval() | CWE-95 | HIGH']) assert.equal(plainFinding(m, RULE), m);
});
