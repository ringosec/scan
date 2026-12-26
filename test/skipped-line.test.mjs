// The terminal report names only the kinds of dependency it skipped, and prints no line when it skipped none.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const LINK = { 'node_modules/a': { resolved: 'packages/a', link: true }, 'packages/a': {} };
const GIT = { 'node_modules/g': { version: '1.0.0', resolved: 'git+ssh://git@github.com/o/g.git#abc' } };

function scan(packages, ...args) {
  const dir = mkdtempSync(join(tmpdir(), 'skipped-line-'));
  made.push(dir);
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'package.json'), '{"dependencies":{"g":"1"}}');
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...packages } }));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '-A'], { cwd: dir });
  // No case here has a package to look up, so a call to OSV would be a bug: the port is closed.
  const r = spawnSync('node', [resolve('src/cli.mjs'), 'scan', '.', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, RINGOSEC_OSV_URL: 'http://127.0.0.1:9' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
}
const line = (out) => out.match(/^ {2}skipped: .*$/m)?.[0];

test('nothing skipped: no line', () => assert.equal(line(scan({})), undefined));
test('one git dependency: only that', () => assert.equal(line(scan(GIT)), '  skipped: 1 git'));
test('two kinds: both', () => assert.equal(line(scan({ ...LINK, ...GIT })), '  skipped: 1 workspace link, 1 git'));
test('--json still has every count', () => {
  assert.deepEqual(JSON.parse(scan(GIT, '--json')).dependencies.skipped, { workspace: 0, git: 1, file: 0, noVersion: 0 });
});
