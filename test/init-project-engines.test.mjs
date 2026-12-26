// `ringosec init --fix` says so when the project's own rules may refuse the runner's Node or npm. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function fix(rules, files = {}) {
  const dir = made[made.push(mkdtempSync(join(tmpdir(), 'init-engines-'))) - 1];
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' }, ...rules }));
  writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git('add', 'package-lock.json');
  const r = spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout + r.stderr;
}
const NODE = /only allows certain Node versions.*\.nvmrc or \.node-version/;
const NPM = /only allows certain npm versions \(devEngines/;
const STRICT = { '.npmrc': 'engine-strict=true\n' };
const engines = { node: '^1.2.3' };

test('engine-strict with a Node range: says to name the version, without the range', () => {
  const out = fix({ engines }, STRICT);
  assert.match(out, NODE);
  assert.doesNotMatch(out, /1\.2\.3/);
});

test('no Node warning when a version is named, or nothing enforces the range', () => {
  for (const files of [{ ...STRICT, '.nvmrc': '24\n' }, { ...STRICT, '.node-version': '24\n' }, {}]) {
    assert.doesNotMatch(fix({ engines }, files), NODE);
  }
  assert.doesNotMatch(fix({}, STRICT), NODE);
});

test('devEngines: a rule that stops npm is named, one that only warns is not', () => {
  const rule = { version: '^1.2.3' };
  const both = fix({ devEngines: { runtime: { name: 'node', ...rule }, packageManager: [{ name: 'npm', ...rule }] } });
  assert.match(both, NODE);
  assert.match(both, NPM);
  assert.doesNotMatch(both, /1\.2\.3/);
  const warns = fix({ devEngines: { packageManager: { name: 'npm', ...rule, onFail: 'warn' } } });
  assert.doesNotMatch(warns, NPM);
});
