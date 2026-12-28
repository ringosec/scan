// The address of an HTTP call comes from the request: the finding says so, and does not call itself a guess.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan } from '../src/engine.mjs';
import { plainFinding } from '../src/message.mjs';

const RULE = 'node-security/no-ssrf';
const LINK = 'https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html';
const TEXT = 'The address of this HTTP call comes from the request: a caller can make this server open other addresses, also internal ones\n'
  + `   Fix: Compare the host with a fixed list before the call, and do not follow a redirect without the same check | CWE-918 | ${LINK}`;

test('a traced address gets the true text; an address from a plain parameter is still not reported', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ringo-ssrf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.js'), [
    'exports.a = (req) => { const x = req.body.t; return fetch(x); };',
    'exports.b = (req) => fetch(req.query.url);',
    'exports.c = (url) => fetch(url);',
    'exports.d = (userUrl) => fetch(userUrl);',
  ].join('\n'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  const found = (await scan(dir)).findings.filter((f) => f.rule === RULE);
  assert.deepEqual(found.map((f) => f.line), [1, 2]);
  for (const f of found) assert.equal(f.message, TEXT, `line ${f.line}`);
});

test('only this rule and only a message we know is changed', () => {
  const known = '🔒 CWE-918 OWASP:A10-SSRF CVSS:9.1 | HTTP call. This is a naming heuristic | LOW [SOC2]\n   Fix: Check it | https://e.com/1';
  assert.match(plainFinding(known, RULE), /^The address of this HTTP call comes from the request/);
  assert.match(plainFinding(known, 'other/rule'), /^HTTP call\. This is a naming heuristic/);
  assert.match(plainFinding(known.replace('CWE-918', 'CWE-20'), RULE), /^HTTP call\. This is a naming heuristic/);
  for (const m of ['no-ssrf in a new shape', 'HTTP call | CWE-918 | LOW']) assert.equal(plainFinding(m, RULE), m);
});
