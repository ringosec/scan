// Git submodules are not read: a scan names them and never calls such a repo clean.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cell } from '../src/fix/body.mjs';

const OK = 'export const a = 1;\n';

// A gitlink needs no network: only the index entry, plus the empty folder a checkout without submodules has.
function inRepo(submodules, use, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'submodules-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, timeout: 30_000 });
  try {
    for (const [name, body] of Object.entries({ 'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}', 'index.js': OK, ...files })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    git('init', '-q');
    git('add', '-A', '-f');
    for (const path of submodules) {
      mkdirSync(join(dir, path), { recursive: true });
      git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${path}`);
    }
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const cli = (dir, ...args) => spawnSync('node', [resolve('src/cli.mjs'), 'scan', dir, ...args], { encoding: 'utf8', timeout: 60_000 });
const json = (dir) => JSON.parse(cli(dir, '--json').stdout).code;
function action(dir, path = '.') {
  const { RINGOSEC_MODE, GITHUB_OUTPUT, ...rest } = process.env;
  const file = join(dir, 'summary.md');
  const log = execFileSync('node', [resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...rest, GITHUB_WORKSPACE: dir, INPUT_PATH: path, 'INPUT_FAIL-ON': 'none', GITHUB_STEP_SUMMARY: file } });
  return { log, summary: existsSync(file) ? readFileSync(file, 'utf8') : '' };
}

test('a submodule is named, and the repo is not called clean', () => inRepo(['vendor/lib'], (dir) => {
  const r = cli(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 submodule was not checked: vendor\/lib$/m);
  assert.doesNotMatch(r.stdout, /clean|keep it that way/i);
  const { log, summary } = action(dir);
  assert.match(log, /^::warning title=ringosec::1 submodule was not checked: vendor\/lib$/m);
  assert.ok(summary.includes(`1 submodule was not checked: ${cell('vendor/lib')}`), summary);
}));

test('several submodules are counted and named; one named like a code file is not linted', () => inRepo(['vendor/a b', 'vendor/é.js'], (dir) => {
  assert.match(cli(dir).stdout, /2 submodules were not checked: vendor\/a b, vendor\/é\.js$/m);
  const code = json(dir);
  assert.equal(code.files, 1);
  assert.equal(code.skipped, 0);
}));

test('only submodules under the scanned path are named', () => inRepo(['vendor/lib', 'app/dep'], (dir) => {
  assert.deepEqual(json(join(dir, 'app')).submodules, ['dep']);
  const { log } = action(dir, 'app');
  assert.match(log, /1 submodule was not checked: dep$/m);
  assert.doesNotMatch(log, /vendor/);
}, { 'app/a.js': OK }));

test('without submodules nothing changes', () => inRepo([], (dir) => {
  const r = cli(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^clean: no code findings and no known advisories$/m);
  assert.doesNotMatch(r.stdout, /submodule/);
  const { log, summary } = action(dir);
  assert.doesNotMatch(log + summary, /submodule/);
  assert.ok(!('submodules' in json(dir)));
}));

test('a submodule name with markup stays inert', () => {
  const name = 'vendor/<img src=x>`|%0A\n::error::x';
  inRepo([name], (dir) => {
    const shown = name.replace('\n', ' ');
    assert.ok(cli(dir).stdout.includes(`not checked: ${shown}\n`));
    const { log, summary } = action(dir);
    assert.doesNotMatch(log, /^::error/m);
    assert.ok(log.includes('%250A ::error::x'), log);
    assert.ok(summary.includes(`not checked: ${cell(shown)}`), summary);
  });
});

test('--json lists the paths', () => inRepo(['vendor/lib'], (dir) => {
  assert.deepEqual(json(dir).submodules, ['vendor/lib']);
}));
