// A workflow without actions/checkout: one line that says what to add, not a stack trace.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX = fileURLToPath(new URL('../src/index.mjs', import.meta.url));

let base;
before(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-no-checkout-'))); });
after(() => rmSync(base, { recursive: true, force: true }));

const folder = (name) => { const dir = join(base, name); mkdirSync(dir); return dir; };
const action = (dir) => spawnSync(process.execPath, [INDEX], {
  cwd: dir, encoding: 'utf8',
  // The ceiling keeps git from finding a repo above the temp folder.
  env: { PATH: process.env.PATH, HOME: base, GITHUB_WORKSPACE: dir, GIT_CEILING_DIRECTORIES: base },
});

test('nothing checked out: one error line that names the missing step', () => {
  const r = action(folder('empty'));
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '::error title=ringosec::nothing is checked out here. Add this step before ringosec/scan: - uses: actions/checkout@v5\n');
  assert.doesNotMatch(r.stderr, /^\s+at /m);
});

test('another git failure keeps its own message', () => {
  const dir = folder('broken');
  writeFileSync(join(dir, '.git'), 'gitdir: ./gone\n');
  const r = action(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^fatal: .*broken/m);
  assert.doesNotMatch(r.stdout, /nothing is checked out/);
});

test('a checkout is scanned as before', () => {
  const dir = folder('repo');
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  const r = action(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ringosec: 0 finding\(s\) in 1 file\(s\)/);
});
