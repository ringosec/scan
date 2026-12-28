// npm-shrinkwrap.json is a package-lock.json under another name, and npm installs from it when both are there.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PLANTED, startStub } from './stub.mjs';

const CLI = resolve('src/cli.mjs');
const made = [];
const lock = (version, lockfileVersion = 3) => JSON.stringify({ lockfileVersion, packages: { '': { dependencies: { [PLANTED]: '*' } }, [`node_modules/${PLANTED}`]: { version } } }, null, 2);
const BAD = lock('1.0.0'), GOOD = lock('2.0.0');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });
const write = (dir, files) => { for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body); };
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'shrinkwrap-'));
  made.push(dir);
  write(dir, { 'a.js': 'export const a = 1;\n', 'package.json': '{}', ...files });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-qm', 'one');
  return dir;
}

let stub;
before(async () => {
  stub = await startStub({
    packages: { [PLANTED]: { versions: { '1.0.0': {}, '2.0.0': {} } } },
    vulns: [{ id: 'MAL-0000-0', name: PLANTED, versions: ['1.0.0'], summary: 'planted' }],
  });
});
after(async () => {
  await stub.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const run = (cwd, ...args) => new Promise((done) => execFile('node', [CLI, ...args],
  { cwd, env: { ...process.env, RINGOSEC_OSV_URL: stub.url, RINGOSEC_NPM_URL: stub.url }, timeout: 60_000 },
  (err, stdout, stderr) => done({ code: err ? err.code : 0, out: stdout + stderr })));

for (const [name, files, code] of [
  ['alone', { 'npm-shrinkwrap.json': BAD }, 1],
  ['beside a clean package-lock.json', { 'npm-shrinkwrap.json': BAD, 'package-lock.json': GOOD }, 1],
  ['clean, beside a bad package-lock.json', { 'npm-shrinkwrap.json': GOOD, 'package-lock.json': BAD }, 0],
  ['named by packageManager npm, beside an old yarn.lock', { 'package.json': '{"packageManager":"npm@11.0.0"}', 'npm-shrinkwrap.json': BAD, 'yarn.lock': '# yarn lockfile v1\n' }, 1],
  ['read as itself, beside a yarn.lock', { 'npm-shrinkwrap.json': BAD, 'yarn.lock': '# yarn lockfile v1\n' }, 1],
]) test(`scan: ${name}`, async () => {
  const r = await run(repo(files), 'scan', '.');
  assert.equal(r.code, code, r.out);
  assert.equal(r.out.includes('MAL-0000-0'), code === 1, r.out);
  assert.match(r.out, /lockfiles? read: .*npm-shrinkwrap\.json/);
  assert.doesNotMatch(r.out, /not supported|not read: .*package-lock|init --fix/);
});

test('scan --sarif points at the line in npm-shrinkwrap.json', async () => {
  const r = await run(repo({ 'npm-shrinkwrap.json': BAD }), 'scan', '.', '--sarif', 'out.sarif');
  assert.equal(r.code, 1, r.out);
  const at = JSON.parse(readFileSync(join(made.at(-1), 'out.sarif'), 'utf8')).runs[0].results.map((x) => x.locations[0].physicalLocation);
  const line = BAD.split('\n').findIndex((l) => l.includes(`node_modules/${PLANTED}`)) + 1;
  assert.deepEqual(at.map((p) => [p.artifactLocation.uri, p.region.startLine]), [['npm-shrinkwrap.json', line]]);
});

test('scan: lockfileVersion 1 and a broken file still stop it, by the right name', async () => {
  const old = await run(repo({ 'npm-shrinkwrap.json': lock('1.0.0', 1) }), 'scan', '.');
  assert.equal(old.code, 2, old.out);
  assert.match(old.out, /lockfileVersion 1 is not supported/);
  const broken = await run(repo({ 'npm-shrinkwrap.json': '{' }), 'scan', '.');
  assert.equal(broken.code, 2, broken.out);
  assert.match(broken.out, /npm-shrinkwrap\.json is not valid JSON/);
});

test('new: a bad version in the shrinkwrap is listed, whatever package-lock.json says', async () => {
  const dir = repo({ 'npm-shrinkwrap.json': GOOD, 'package-lock.json': GOOD });
  assert.deepEqual(await run(dir, 'new', '--base', 'HEAD'), { code: 0, out: '' });
  write(dir, { 'npm-shrinkwrap.json': BAD });
  const r = await run(dir, 'new', '--base', 'HEAD');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /MAL-0000-0/);
  const stale = repo({ 'npm-shrinkwrap.json': BAD, 'package-lock.json': GOOD });
  assert.deepEqual(await run(stale, 'new', '--base', 'HEAD'), { code: 0, out: '' }, 'the base is read from its shrinkwrap too');
});

test('new: `npm shrinkwrap` only renames the lockfile, so nothing is new', async () => {
  const dir = repo({ 'package-lock.json': GOOD });
  renameSync(join(dir, 'package-lock.json'), join(dir, 'npm-shrinkwrap.json'));
  assert.deepEqual(await run(dir, 'new', '--base', 'HEAD'), { code: 0, out: '' });
});

test('new: a base shrinkwrap in the old format is compared', async () => {
  const old = JSON.stringify({ lockfileVersion: 1, dependencies: { [PLANTED]: { version: '2.0.0' } } });
  const dir = repo({ 'npm-shrinkwrap.json': old });
  write(dir, { 'npm-shrinkwrap.json': GOOD });
  const r = await run(dir, 'new', '--base', 'HEAD');
  assert.equal(r.code, 0, r.out);
});

test('init --fix still refuses it: the weekly PR may only write package-lock.json', async () => {
  const r = await run(repo({ 'npm-shrinkwrap.json': GOOD, 'package-lock.json': GOOD }), 'init', '--fix');
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /npm-shrinkwrap\.json is not supported/);
});
