// A finding says what is wrong first, without the score, the severity word and the compliance names.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import node from 'eslint-plugin-node-security';
import secure from 'eslint-plugin-secure-coding';
import mcp from 'eslint-plugin-mcp-sdk-security';
import { scan } from '../src/engine.mjs';
import { plainFinding } from '../src/message.mjs';

const text = (plugin, rule, id) => plugin.rules[rule].meta.messages[id];

test('real messages: what is wrong, the fix, the CWE number, the link', () => {
  assert.equal(plainFinding(text(node, 'detect-child-process', 'childProcessCommandInjection')),
    'Command injection detected\n   Fix: Use execFile/spawn with {shell: false} and array args | CWE-78 | https://owasp.org/www-community/attacks/Command_Injection');
  assert.equal(plainFinding(text(node, 'no-buffer-overread', 'userControlledBufferIndex')),
    'Buffer accessed with user-controlled index\n   Fix: Validate user input before using as buffer index | CWE-126 | https://cwe.mitre.org/data/definitions/126.html');
  assert.equal(plainFinding(text(secure, 'no-improper-sanitization', 'incompleteHtmlEscaping')),
    'HTML escaping misses dangerous characters\n   Fix: Escape all HTML special characters: & < > " \' | CWE-116 | https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html');
  assert.match(plainFinding(text(mcp, 'no-credential-leak-in-tool', 'envInResult')),
    /^This tool result carries [\s\S]*\n   Fix: Return only [\s\S]* \| CWE-526 \| https:\/\/\S+$/);
});

test('every message of the three plugins that names a CWE is made plain', () => {
  const all = [node, secure, mcp].flatMap((p) => Object.values(p.rules).flatMap((r) => Object.values(r.meta.messages ?? {}))).filter((m) => /^\S+ CWE-\d+/.test(m));
  assert.ok(all.length > 100, `only ${all.length} messages`);
  // The severity can be a value the rule fills in before the engine sees it.
  const left = all.map((m) => plainFinding(m.replace(/\{\{(severity|riskLevel)\}\}/g, 'HIGH'))).filter((m) => /CVSS:|OWASP:A|\[SOC2|^\S+ CWE-/.test(m));
  assert.deepEqual(left, []);
});

test('text that is not ours to cut stays', () => {
  for (const m of ['Unexpected thing.', 'a | b | HIGH', '🔒 CWE-1 | no fix line | HIGH', '']) assert.equal(plainFinding(m), m);
  assert.equal(plainFinding('🔒 CWE-78 OWASP:A05-Injection CVSS:9.8 | `a | b` runs | in a shell | HIGH [SOC2]\n   Fix: use x | y | https://e.com/1'),
    '`a | b` runs | in a shell\n   Fix: use x | y | CWE-78 | https://e.com/1');
});

test('the engine gives the plain text, with the same rule and line', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ringo-message-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.js'), "const { exec } = require('child_process');\nmodule.exports = (req) => exec('ls ' + req.query.p);\n");
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  const { findings } = await scan(dir);
  assert.ok(findings.length);
  for (const f of findings) {
    assert.equal(f.line, 2);
    assert.match(f.message, /\n   Fix: [\s\S]*\| CWE-\d+ \| https:/);
    assert.doesNotMatch(f.message, /CVSS|SOC2|OWASP:|^\S+ CWE-/);
  }
});
