// A file that could not be parsed was not checked: each output names it and its line, so the owner can find it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const BROKEN = 'export const a = 1;\nconst = ;\n';

function inRepo(files, check) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-named-'));
  try {
    for (const [name, content] of Object.entries({ 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}', ...files })) writeFileSync(join(dir, name), content);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const cli = (dir, ...args) => spawnSync('node', [resolve('src/cli.mjs'), 'scan', dir, ...args], { encoding: 'utf8', timeout: 60_000 });
const action = (dir) => spawnSync('node', [resolve('src/index.mjs')], { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, GITHUB_WORKSPACE: dir } });
const count = (text, re) => (text.match(re) ?? []).length;

test('one broken file is named with its line in the CLI, the Action and JSON', () => inRepo({ 'broken.js': BROKEN, 'fine.js': 'export const a = 1;\n' }, (dir) => {
  const r = cli(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 file could not be parsed and was not checked/);
  assert.match(r.stdout, /^ +broken\.js:2 \S/m);
  const a = action(dir);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /^::warning file=broken\.js,line=2,title=ringosec::not checked, could not be parsed: \S/m);
  const { code } = JSON.parse(cli(dir, '--json').stdout);
  assert.equal(code.parseErrors, 1);
  assert.deepEqual(code.unparsed.map(({ file, line }) => ({ file, line })), [{ file: 'broken.js', line: 2 }]);
  assert.match(code.unparsed[0].error, /^(?!Parsing error)\S/);
}));

test('of 12 broken files the text names 10 and counts the other 2; JSON names all', () => inRepo(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`b${10 + i}.js`, BROKEN])), (dir) => {
  const { stdout } = cli(dir);
  assert.match(stdout, /12 files could not be parsed and were not checked/);
  assert.equal(count(stdout, /^ +b\d+\.js:2 /gm), 10);
  assert.match(stdout, /and 2 more/);
  const log = action(dir).stdout;
  assert.equal(count(log, /^::warning file=b\d+\.js,line=2,/gm), 10);
  assert.match(log, /and 2 more/);
  assert.equal(JSON.parse(cli(dir, '--json').stdout).code.unparsed.length, 12);
}));

test('nothing is printed when every file parses', () => inRepo({ 'fine.js': 'export const a = 1;\n' }, (dir) => {
  assert.doesNotMatch(cli(dir).stdout, /parsed/);
  assert.doesNotMatch(action(dir).stdout, /parsed/);
  assert.deepEqual(JSON.parse(cli(dir, '--json').stdout).code.unparsed, []);
}));

test('the error shown is the real mistake, in an ES module and in a CommonJS file', () => inRepo({ 'esm.js': BROKEN, 'cjs.js': 'if (process.env.SKIP) return;\nconst = ;\n' }, (dir) => {
  const { code } = JSON.parse(cli(dir, '--json').stdout);
  assert.deepEqual(code.unparsed.map(({ file, line }) => `${file}:${line}`).sort(), ['cjs.js:2', 'esm.js:2']);
}));
