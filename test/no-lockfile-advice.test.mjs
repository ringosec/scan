// No lockfile in the scanned folder: point a workspace member to the root lockfile that covers it, and do not fail a
// project that has no dependencies. Dependencies that cannot be checked still exit 2.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const ROOT = { 'package.json': '{"workspaces":["packages/*"]}', 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { workspaces: ['packages/*'] }, 'packages/a': {}, 'node_modules/a': { resolved: 'packages/a', link: true } } }) };
const DEPS = '{"dependencies":{"x":"1"}}';

function scan(files, from = '.', ...args) {
  const dir = mkdtempSync(join(tmpdir(), 'no-lockfile-'));
  made.push(dir);
  for (const [name, body] of Object.entries({ 'a.js': 'export const a = 1;\n', ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '-A', '-f'], { cwd: dir });
  // No case here has a package to look up, so a call to OSV would be a bug: the port is closed.
  const r = spawnSync('node', [CLI, 'scan', ...(args.length ? args : ['.'])], { cwd: join(dir, from), encoding: 'utf8', env: { ...process.env, RINGOSEC_OSV_URL: 'http://127.0.0.1:9' } });
  return { code: r.status, stdout: r.stdout, next: r.stdout.trimEnd().split('\n').at(-1) };
}

test('inside a workspace member: scan the root that has the lockfile', () => {
  const r = scan({ ...ROOT, 'packages/a/package.json': DEPS }, 'packages/a');
  assert.equal(r.code, 2, r.stdout);
  assert.match(r.next, /^Next: run `ringosec scan \.\.\/\.\.`: the lockfile there covers this workspace\.$/);
});

test('a workspace member named from the root', () => {
  assert.match(scan({ ...ROOT, 'packages/a/package.json': DEPS }, '.', 'packages/a').next, /^Next: run `ringosec scan \.`: /);
});

test('a folder that the root workspaces leave out keeps the npm advice', () => {
  const r = scan({ ...ROOT, 'tools/b/package.json': DEPS }, 'tools/b');
  assert.equal(r.code, 2, r.stdout);
  assert.match(r.next, /`npm install --package-lock-only`/);
});

test('no dependencies: nothing to check, exit by the code findings', () => {
  const r = scan({ 'package.json': '{"name":"x","dependencies":{}}' });
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /^Dependencies: package\.json lists none, so there is nothing to check$/m);
  const json = scan({ 'package.json': '{}' }, '.', '.', '--json');
  assert.equal(json.code, 0, json.stdout);
  assert.deepEqual(JSON.parse(json.stdout).dependencies, { ran: true, checked: 0, skipped: { workspace: 0, git: 0, file: 0, noVersion: 0 }, advisories: [] });
});

for (const [name, files] of Object.entries({
  dependencies: { 'package.json': DEPS },
  devDependencies: { 'package.json': '{"devDependencies":{"x":"1"}}' },
  optionalDependencies: { 'package.json': '{"optionalDependencies":{"x":"1"}}' },
  peerDependencies: { 'package.json': '{"peerDependencies":{"x":"1"}}' },
  workspaces: { 'package.json': '{"workspaces":["p"]}', 'p/package.json': DEPS },
  'pnpm workspaces': { 'package.json': '{}', 'pnpm-workspace.yaml': 'packages: [p]\n', 'p/package.json': DEPS },
  'a broken package.json': { 'package.json': '{' },
  'no package.json': {},
})) {
  test(`${name} without a lockfile: still exit 2`, () => {
    const r = scan(files);
    assert.equal(r.code, 2, r.stdout);
    assert.match(r.stdout, /advisory check did not run/);
  });
}
