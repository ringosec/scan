// The last lines of a first run fit what that run found.
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
let server, url;
before(async () => {
  // Every package named fix-something has one advisory, fixed in 2.0.0.
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: q.package.name.startsWith('fix-') ? [{ id: q.package.name }] : [] })) }));
    const id = req.url.split('/').pop();
    res.end(JSON.stringify({ id, summary: 'bad', affected: [{ package: { ecosystem: 'npm', name: id }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function folder(files, git = true) {
  const dir = mkdtempSync(join(tmpdir(), 'advice-fits-'));
  made.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  if (git) for (const args of [['init', '-q'], ['add', '-A']]) spawnSync('git', args, { cwd: dir });
  return dir;
}
const npm = (dependencies, installed) => ({
  'package.json': JSON.stringify({ dependencies }),
  'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies }, ...installed } }),
});
const DIRECT = { 'node_modules/fix-direct': { version: '1.0.0' } };
const VIA = { 'node_modules/clean': { version: '1.0.0', dependencies: { 'fix-deep': '^1.0.0' } }, 'node_modules/fix-deep': { version: '1.0.0' } };
// GIT_CEILING_DIRECTORIES: the temp folder is in no repository, whatever sits above it.
const run = (dir, ...args) => new Promise((done) => execFile('node', [CLI, ...args], { cwd: dir, timeout: 60_000, env: { ...process.env, RINGOSEC_OSV_URL: url, GIT_CEILING_DIRECTORIES: dirname(dir) } }, (e, out, err) => done({ code: e ? e.code : 0, out, err, next: out.trimEnd().split('\n').at(-1) })));
const CODE = { 'a.js': 'export const a = 1;\n' };

test('only direct packages: nothing about others or "via"', async () => {
  const { next } = await run(folder({ ...CODE, ...npm({ 'fix-direct': '^1.0.0' }, DIRECT) }), 'scan');
  assert.match(next, /^Next: upgrade the packages above to their "fixed in" versions, then run `ringosec scan` again\./);
  assert.doesNotMatch(next, /others|"via"|not be enough/);
});

test('only indirect packages: nothing about direct ones', async () => {
  const { next } = await run(folder({ ...CODE, ...npm({ clean: '^1.0.0' }, VIA) }), 'scan');
  assert.match(next, /^Next: upgrade the packages above named after "via", which may not be enough; then run `ringosec scan` again\./);
  assert.doesNotMatch(next, /direct|others/);
});

test('direct and indirect packages: both sentences, as before', async () => {
  const { next } = await run(folder({ ...CODE, ...npm({ 'fix-direct': '^1.0.0', clean: '^1.0.0' }, { ...DIRECT, ...VIA }) }), 'scan');
  assert.match(next, /^Next: upgrade the packages above that are direct to their "fixed in" versions; for the others, upgrade the package named after "via", which may not be enough; then run `ringosec scan` again\./);
});

test('no git: the advisories get their advice, then the git line, and git itself prints nothing', async () => {
  const { code, out, err, next } = await run(folder(npm({ 'fix-direct': '^1.0.0' }, DIRECT), false), 'scan');
  assert.equal(code, 2);
  assert.equal(err, '');
  assert.match(out, /fix-direct@1\.0\.0/);
  assert.match(next, /^Next: upgrade the packages above to their "fixed in" versions.*inside a git repository/);
});

test('no git and no advisories: only the git line', async () => {
  const { code, err, next } = await run(folder(npm({ clean: '^1.0.0' }, { 'node_modules/clean': { version: '1.0.0' } }), false), 'scan');
  assert.equal(code, 2);
  assert.equal(err, '');
  assert.match(next, /^Next: run `ringosec scan` on a folder inside a git repository/);
});

test('a Python repo: init --fix says it is for npm projects', async () => {
  const dir = folder({ 'app.py': 'print(1)\n' });
  const { code, out, err } = await run(dir, 'init', '--fix');
  assert.equal(code, 2);
  assert.match(out + err, /The weekly fix works on npm projects only, and there is no package\.json in this repository\. No file was written\./);
  assert.ok(!existsSync(join(dir, '.github')));
});

const NO_CODE = /No JavaScript or TypeScript file was found in this repository/;
test('a Python repo: init writes the scan and says that no JS or TS was found', async () => {
  const dir = folder({ 'app.py': 'print(1)\n' });
  const { code, out } = await run(dir, 'init');
  assert.equal(code, 0);
  assert.match(out, NO_CODE);
  assert.ok(existsSync(join(dir, '.github/workflows')));
});

test('a package.json or a code file, even before git add: init says nothing about it', async () => {
  for (const files of [CODE, { 'web/package.json': '{}' }]) {
    const dir = folder({ 'app.py': 'print(1)\n' });
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    assert.doesNotMatch((await run(dir, 'init')).out, NO_CODE);
  }
});
