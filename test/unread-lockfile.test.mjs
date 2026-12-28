// A lockfile we cannot read, next to one we can: never "clean" about versions the project does not install.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { lockDir } from '../src/fix/plan.mjs';

const CLI = resolve('src/cli.mjs');
const made = [];
const lock = (version) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/dep': { version } } });
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });
const write = (dir, files) => { for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body); };
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'unread-lockfile-'));
  made.push(dir);
  write(dir, { 'a.js': 'export const a = 1;\n', 'package.json': '{}', ...files });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-qm', 'one');
  return dir;
}

let server, url;
before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => res.end(JSON.stringify(req.url === '/v1/querybatch' ? { results: [{}] } : { time: {} })));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const run = (cwd, ...args) => new Promise((done) => execFile('node', [CLI, ...args],
  { cwd, env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url }, timeout: 60_000 },
  (err, stdout, stderr) => done({ code: err ? err.code : 0, out: stdout + stderr })));

const BUN = { 'package.json': '{"packageManager":"bun@1.3.0"}', 'package-lock.json': lock('2.0.0') };
for (const [name, files, file] of [
  ['npm-shrinkwrap.json wins over package-lock.json, as in npm', { 'npm-shrinkwrap.json': lock('1.0.0'), 'package-lock.json': lock('2.0.0') }, 'npm-shrinkwrap.json'],
  ['packageManager npm: its shrinkwrap wins over an old yarn.lock', { 'package.json': '{"packageManager":"npm@11.0.0"}', 'npm-shrinkwrap.json': lock('1.0.0'), 'yarn.lock': '# yarn lockfile v1\n' }, 'npm-shrinkwrap.json'],
  ['packageManager bun: an old package-lock.json does not stand in for bun.lock', { ...BUN, 'bun.lock': '{}' }, 'bun.lock'],
  ['packageManager bun: nor for bun.lockb', { ...BUN, 'bun.lockb': 'x' }, 'bun.lockb'],
  ['bun.lock alone', { 'bun.lock': '{}' }, 'bun.lock'],
]) test(name, async () => {
  const dir = repo(files);
  const r = await run(dir, 'scan', '.');
  assert.equal(r.code, 2, r.out);
  assert.ok(r.out.includes(`the advisory check did not run: ${file} is not supported; only`), r.out);
  assert.doesNotMatch(r.out, /clean|undefined|lockfile read/);
  if (Object.keys(files).length > 1) assert.throws(() => lockDir(dir, '.'), (e) => e.message.includes(file));
});

test('new: a move in the shrinkwrap alone is not passed over', async () => {
  const dir = repo({ 'npm-shrinkwrap.json': lock('2.0.0'), 'package-lock.json': lock('2.0.0') });
  write(dir, { 'npm-shrinkwrap.json': lock('1.0.0') });
  const r = await run(dir, 'new', '--base', 'HEAD');
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /npm-shrinkwrap\.json is not supported; only/);
});

for (const file of ['bun.lock', 'bun.lockb']) test(`new: a ${file} the branch changes is named, and the check does not pass`, async () => {
  const dir = repo({ [file]: 'one', 'package-lock.json': lock('2.0.0') });
  assert.deepEqual(await run(dir, 'new', '--base', 'HEAD'), { code: 0, out: '' }, 'unchanged: silent, as before');
  write(dir, { [file]: 'two' });
  const r = await run(dir, 'new', '--base', 'HEAD');
  assert.deepEqual(r, { code: 2, out: `Not checked: ${file} changed on this branch, and it cannot be read\n` });
});

test('new: what the readable lockfile adds is still listed before an unread bun.lock', async () => {
  const dir = repo({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }) });
  write(dir, { 'bun.lock': 'new', 'package-lock.json': lock('2.0.0') });
  git(dir, 'add', '-A');
  const r = await run(dir, 'new', '--base', 'HEAD');
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /dep[\s\S]*Not checked: bun\.lock changed on this branch, and it cannot be read\n/);
});

test('new: an unread lockfile that only moved with its folder, or that the project says it does not use, is not reported', async () => {
  const dir = repo({ 'bun.lock': 'one', 'package-lock.json': lock('2.0.0') });
  mkdirSync(join(dir, 'app'));
  git(dir, 'mv', 'bun.lock', 'package-lock.json', 'package.json', 'app');
  assert.doesNotMatch((await run(dir, 'new', 'app', '--base', 'HEAD')).out, /cannot be read/);
  write(dir, { 'app/bun.lock': 'two' });
  assert.match((await run(dir, 'new', 'app', '--base', 'HEAD')).out, /^Not checked: bun\.lock changed/m);
  const named = repo({ 'package.json': '{"packageManager":"npm@11.0.0"}', 'bun.lock': 'one', 'package-lock.json': lock('2.0.0') });
  write(named, { 'bun.lock': 'two' });
  assert.deepEqual(await run(named, 'new', '--base', 'HEAD'), { code: 0, out: '' });
});

test('bun.lock and no packageManager: the other lockfile is read, bun.lock is named, and nothing is called clean', async () => {
  const r = await run(repo({ 'bun.lock': '{}', 'package-lock.json': lock('2.0.0') }), 'scan', '.');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^ {2}lockfile read: package-lock\.json; not read: bun\.lock$/m);
  assert.match(r.out, /^no code findings and no known advisories \(bun\.lock was not checked\)$/m);
  assert.match(r.out, /^Next: delete bun\.lock if your project no longer uses it/m);
});

test('a plain package-lock.json is still clean', async () => {
  const r = await run(repo({ 'package-lock.json': lock('2.0.0') }), 'scan', '.');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^clean: /m);
  assert.doesNotMatch(r.out, /lockfile read/);
});
