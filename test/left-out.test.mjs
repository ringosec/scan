// A scan that left findings or files out says so, and never prints "clean" over what it did not report.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const BAD = "import { exec } from 'node:child_process';\nexport const run = (req) => { exec('ping ' + req.query.host); eval(req.body.code); };\n";
const OFF = `/* eslint-disable */\n${BAD}`;
const OK = 'export const a = 1;\n';

function inRepo(files, use) {
  const dir = mkdtempSync(join(tmpdir(), 'left-out-'));
  try {
    for (const [name, body] of Object.entries({ 'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}', ...files })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    for (const args of [['init', '-q'], ['add', '-A', '-f']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const cli = (dir, ...args) => spawnSync('node', [resolve('src/cli.mjs'), 'scan', dir, ...args], { encoding: 'utf8', timeout: 60_000 });
function action(dir) {
  const { RINGOSEC_MODE, GITHUB_OUTPUT, ...rest } = process.env;
  const file = join(dir, 'summary.md');
  const log = execFileSync('node', [resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...rest, GITHUB_WORKSPACE: dir, INPUT_PATH: '.', 'INPUT_FAIL-ON': 'none', GITHUB_STEP_SUMMARY: file } });
  return { log, summary: existsSync(file) ? readFileSync(file, 'utf8') : '' };
}

test('findings an inline comment turned off are counted, and the repo is not called clean', () => inRepo({ 'a.js': OFF }, (dir) => {
  const r = cli(dir);
  assert.equal(r.status, 0, r.stderr);
  const said = /\d+ findings? turned off by inline comments/;
  assert.match(r.stdout, said);
  assert.doesNotMatch(r.stdout, /clean|keep it that way/i);
  const { log, summary } = action(dir);
  assert.match(log, said);
  assert.match(summary, said);
  const { code } = JSON.parse(cli(dir, '--json').stdout);
  assert.deepEqual(Object.keys(code), ['ran', 'files', 'skipped', 'mcpRules', 'parseErrors', 'unparsed', 'crashes', 'findings']);
}));

test('build, coverage and out are scanned unless they sit next to a package.json', () => inRepo({ 'src/coverage/policy.js': BAD, 'src/out/x.js': BAD, 'src/build/y.js': BAD }, (dir) => {
  const r = cli(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  for (const file of ['src/coverage/policy.js', 'src/out/x.js', 'src/build/y.js']) assert.ok(r.stdout.includes(`${file}:`), file);
}));

test('skipped files are counted with their folders: root dist/ and coverage/, and a package below', () => inRepo({ 'a.js': OK, 'dist/a.js': BAD, 'coverage/b.js': BAD, 'web/package.json': '{}', 'web/out/c.js': BAD }, (dir) => {
  const r = cli(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const said = /3 build output, copied code or fixture files skipped\b.*coverage\/.*dist\/.*web\/out\//;
  assert.match(r.stdout, said);
  assert.match(r.stdout, /^clean: /m);
  const { log, summary } = action(dir);
  assert.match(log, said);
  assert.match(summary.replaceAll('`', ''), said);
}));

test('no file checked is never clean', () => inRepo({ 'dist/a.js': BAD }, (dir) => {
  const r = cli(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /no JS or TS file was checked/);
  assert.doesNotMatch(r.stdout, /clean|keep it that way/i);
  const { log, summary } = action(dir);
  assert.match(log, /no JS or TS file was checked/);
  assert.match(summary, /no JS or TS file was checked/);
}));
