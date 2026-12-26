// First-run mistakes get a message that leads the right way: a pnpm or Yarn workspace member, an Action `path` that is
// not a folder, and a --sarif folder that does not exist.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'first-run-'));
  made.push(dir);
  for (const [name, body] of Object.entries({ 'a.js': 'export const a = 1;\n', ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '-A', '-f'], { cwd: dir });
  return dir;
}
// No case here has a package to look up, so a call to OSV would be a bug: the port is closed.
const cli = (cwd, ...args) => spawnSync('node', [resolve('src/cli.mjs'), 'scan', ...args], { cwd, encoding: 'utf8', timeout: 60_000, env: { ...process.env, RINGOSEC_OSV_URL: 'http://127.0.0.1:9' } });
const next = (r) => r.stdout.trimEnd().split('\n').at(-1);
function action(dir, path) {
  const { RINGOSEC_MODE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, ...rest } = process.env;
  return spawnSync('node', [resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...rest, GITHUB_WORKSPACE: dir, INPUT_PATH: path } });
}

const DEPS = '{"dependencies":{"x":"1"}}';
const PNPM = (quote = '') => ({
  'package.json': '{}',
  'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  ${quote}packages/a${quote}: {}\n\npackages:\n\n  tools/b: {}\n`,
});
const YARN = { 'package.json': '{"workspaces":["packages/*"]}', 'yarn.lock': '# yarn lockfile v1\n' };
const MEMBERS = { 'packages/a/package.json': DEPS, 'tools/b/package.json': DEPS };

for (const [name, root] of Object.entries({ pnpm: PNPM(), 'pnpm, quoted folder': PNPM("'"), yarn: YARN })) {
  test(`${name}: a workspace member points to the root, never to npm install`, () => {
    const dir = repo({ ...root, ...MEMBERS });
    const r = cli(join(dir, 'packages/a'), '.');
    assert.equal(r.status, 2, r.stdout);
    assert.match(next(r), /^Next: run `ringosec scan \.\.\/\.\.`: the lockfile there covers this workspace\.$/);
    assert.doesNotMatch(r.stdout, /npm install/);
    assert.match(next(cli(dir, 'packages/a')), /^Next: run `ringosec scan \.`: /);
  });

  test(`${name}: a folder outside the workspaces keeps today's advice`, () => {
    assert.match(next(cli(join(repo({ ...root, ...MEMBERS }), 'tools/b'), '.')), /`npm install --package-lock-only`/);
  });
}

test('the workspace root can sit below the top of the repo', () => {
  const files = Object.entries({ ...PNPM(), ...MEMBERS }).map(([k, v]) => [`app/${k}`, v]);
  assert.match(next(cli(join(repo(Object.fromEntries(files)), 'app/packages/a'), '.')), /`ringosec scan \.\.\/\.\.`/);
});

for (const [path, said] of [['nope', 'there is no folder nope'], ['a.js', 'there is no folder a.js'], ['..', '.. is outside the checkout']]) {
  test(`Action path "${path}": a plain message, no stack trace`, () => {
    const r = action(repo({}), path);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.stdout.trim(), `::error title=ringosec::path: ${said}`);
    assert.equal(r.stderr, '');
  });
}

test('Action path to a folder in the checkout still scans', () => {
  const r = action(repo({ 'sub/b.js': 'export const b = 1;\n' }), 'sub');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 finding\(s\) in 1 file/);
});

test('--sarif into a folder that does not exist: name it, and still print the report', () => {
  const dir = repo({ 'package.json': '{}', 'a.js': 'export const run = (x) => eval(x);\n' });
  const r = cli(dir, '.', '--sarif', 'missing/x.sarif');
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /^ringosec: missing\/x\.sarif was not written: there is no folder missing$/m);
  assert.doesNotMatch(r.stderr, /usage:|ENOENT/);
  assert.match(r.stdout, /a\.js/);
  assert.match(next(r), /^Next: /);
  const json = cli(dir, '.', '--sarif', 'missing/x.sarif', '--json');
  assert.equal(json.status, 2);
  assert.equal(JSON.parse(json.stdout).code.findings.length > 0, true);
  mkdirSync(join(dir, 'missing'));
  assert.equal(cli(dir, '.', '--sarif', 'missing/x.sarif').status, 1);
  assert.equal(existsSync(join(dir, 'missing/x.sarif')), true);
});
