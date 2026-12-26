// Some Windows editors save a file with a byte order mark first. npm reads such a project, so Ringo does too.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { readLockfile } from '../src/advisories.mjs';
import { readProject } from '../src/fix/resolve.mjs';
import { advisorySarif } from '../src/sarif.mjs';

const MARK = '\uFEFF';
const PKG = '{"name":"x","scripts":{"test":"node --test"},"dependencies":{"a":"^1.0.0"}}\n';
const LOCK = `${JSON.stringify({
  name: 'x', lockfileVersion: 3,
  packages: { '': { name: 'x', dependencies: { a: '^1.0.0' } }, 'node_modules/a': { version: '1.0.0' } },
}, null, 2)}\n`;
const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

function project({ pkg = PKG, lock = LOCK } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mark-')));
  made.push(dir);
  writeFileSync(join(dir, 'package.json'), pkg);
  writeFileSync(join(dir, 'package-lock.json'), lock);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}
const initFix = (dir) => spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', dir], { encoding: 'utf8' });

test('a mark in the lockfile gives the same packages as without it', () => {
  assert.deepEqual(readLockfile(project({ lock: MARK + LOCK })), readLockfile(project()));
});

test('the Security tab gets the same line in the lockfile', () => {
  const found = [{ id: 'GHSA-x', package: 'a', version: '1.0.0', relation: 'direct', summary: 'bad', severity: 'HIGH' }];
  const sarif = (files) => advisorySarif(found, project(files), ['package-lock.json'], '');
  assert.deepEqual(sarif({ lock: MARK + LOCK }), sarif());
});

test('init --fix writes its file with a mark in package.json, the lockfile or both', () => {
  for (const files of [{ pkg: MARK + PKG }, { lock: MARK + LOCK }, { pkg: MARK + PKG, lock: MARK + LOCK }]) {
    const dir = project(files);
    const { status, stdout, stderr } = initFix(dir);
    assert.equal(status, 0, stdout + stderr);
    assert.ok(existsSync(join(dir, '.github/workflows/ringosec-fix.yml')));
  }
});

test('the weekly fix reads the project', () => {
  const dir = project({ pkg: MARK + PKG, lock: MARK + LOCK });
  assert.equal(readProject(dir, '.').dir, dir);
});

test('try.sh sees the test script', () => {
  const dir = project({ pkg: MARK + PKG });
  const temp = mkdtempSync(join(tmpdir(), 'mark-try-'));
  made.push(temp);
  const plan = JSON.stringify({ group: { 'package.json': PKG }, leaveOneOut: [] });
  writeFileSync(join(temp, 'plan.json'), plan);
  writeFileSync(join(temp, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const done = spawnSync('bash', [resolve('try/try.sh')], {
    cwd: dir, encoding: 'utf8', timeout: 50_000,
    env: {
      PATH: `${temp}:${process.env.PATH}`, HOME: temp, RUNNER_TEMP: temp, TARGET_PATH: '.', TEST_COMMAND: 'npm test',
      GITHUB_OUTPUT: join(temp, 'output'), GITHUB_STEP_SUMMARY: join(temp, 'summary'),
      PLAN_FILE: join(temp, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
    },
  });
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const said = existsSync(join(temp, 'summary')) ? readFileSync(join(temp, 'summary'), 'utf8') : '';
  assert.doesNotMatch(done.stdout + said, /no test script/);
});

test('broken JSON still stops with the same message and exit code', () => {
  for (const start of ['', MARK]) {
    const { status, stdout, stderr } = initFix(project({ pkg: `${start}{"name":` }));
    assert.equal(status, 2);
    assert.match(stdout + stderr, /package\.json is not valid JSON/);
    assert.throws(() => readLockfile(project({ lock: `${start}{"name":` })), /package-lock\.json is not valid JSON/);
  }
});
