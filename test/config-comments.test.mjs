// A repo's own `/* eslint rule: ... */` comments never add a finding, and what they turn off is counted, not hidden.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const BAD = 'import { exec } from "node:child_process";\nexport function ping(req, res) {\n  exec("ls " + req.query.p, (e, out) => res.end(out));\n}\n';
const RULES = ['node-security/detect-child-process', 'node-security/no-shell-injection'];
const OFF = `/* eslint ${RULES.map((r) => `${r}: off`).join(', ')} */\n`;

function scan(body, file = 'a.js') {
  const dir = mkdtempSync(join(tmpdir(), 'config-comments-'));
  try {
    writeFileSync(join(dir, file), body);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const run = (...args) => spawnSync('node', [resolve('src/cli.mjs'), 'scan', dir, ...args], { encoding: 'utf8', timeout: 60_000 }).stdout;
    const { RINGOSEC_MODE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, ...env } = process.env;
    const log = execFileSync('node', [resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, GITHUB_WORKSPACE: dir, INPUT_PATH: '.', 'INPUT_FAIL-ON': 'none' } });
    const text = run();
    return { rules: JSON.parse(run('--json')).code.findings.map((f) => f.rule), text, log, counted: Number(/(\d+) findings? turned off by inline comments, not listed/.exec(text)?.[1] ?? 0) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const plain = scan(BAD);

test('the planted bug is a finding without comments', () => {
  assert.ok(plain.rules.length > 0);
  assert.equal(plain.counted, 0);
});

test('style rules that a comment turns on are not findings', () => {
  const r = scan('/* eslint no-console: "error", max-len: ["error", 20] */\nconsole.log("a line longer than twenty characters");\n');
  assert.deepEqual(r.rules, []);
  assert.equal(r.counted, 0);
  assert.doesNotMatch(r.log, /no-console|max-len/);
});

test('style rules do not push out the real finding next to them', () => {
  assert.deepEqual(scan(`/* eslint no-var: error, max-len: [error, 20] */\n${BAD}`).rules, plain.rules);
});

test('rules that a comment turns off are counted like eslint-disable, one per place', () => {
  const r = scan(`${OFF}${BAD}${BAD.split('\n').slice(1).join('\n').replace('ping', 'pong')}`);
  assert.deepEqual(r.rules, []);
  assert.equal(r.counted, 2);
  assert.doesNotMatch(r.text, /clean/i);
  assert.match(r.log, /::warning title=ringosec::2 findings turned off by inline comments, not listed/);
});

test('the same in a CommonJS file, which is read a second time', () => {
  const r = scan(`${OFF}const { exec } = require("node:child_process");\nexports.ping = (req, res) => exec("ls " + req.query.p, () => res.end());\nif (!exec) return;\n`);
  assert.deepEqual(r.rules, []);
  assert.equal(r.counted, 1);
});

test('a comment with options the rule does not accept is not a finding, and hides none', () => {
  const r = scan(`/* eslint ${RULES[0]}: ["error", { nonsense: 1 }] */\n${BAD}`);
  assert.deepEqual(r.rules, plain.rules);
  assert.doesNotMatch(r.text + r.log, /Inline configuration/);
});

test('eslint-disable is counted as before, also next to a config comment', () => {
  const off = BAD.replace('  exec(', '  // eslint-disable-next-line\n  exec(');
  for (const body of [off, `/* eslint no-console: error */\n${off}`]) {
    const r = scan(body);
    assert.deepEqual(r.rules, []);
    assert.equal(r.counted, 1);
  }
});
