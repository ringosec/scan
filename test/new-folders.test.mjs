// `ringosec new` reads one folder's lockfile: other folders whose lockfile the branch changed must be named.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

let server, dir;
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
const write = (folder, version) => {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { a: version } }, 'node_modules/a': { version } } }));
};
const run = (path = '.', base = 'main') => new Promise((done) => {
  const url = `http://127.0.0.1:${server.address().port}`;
  const child = spawn('node', [resolve('src/cli.mjs'), 'new', path, '--base', base], { cwd: dir, env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => done({ status, stdout, stderr }));
});

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => res.end(JSON.stringify(req.url === '/v1/querybatch' ? { results: JSON.parse(body).queries.map(() => ({})) } : { time: {} })));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach((t) => {
  dir = mkdtempSync(join(tmpdir(), 'ringosec-folders-'));
  const mine = dir;
  t.after?.(() => rmSync(mine, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  for (const folder of ['.', 'app', "it's here"]) write(folder, '1.0.0');
  git('add', '.'); git('commit', '-qm', 'base'); git('switch', '-qc', 'work');
});

test('silent when no other lockfile changed on the branch, also when the base moved on', async () => {
  write('.', '2.0.0'); git('commit', '-qam', 'mine');
  git('switch', '-q', 'main'); write('app', '3.0.0'); git('commit', '-qam', 'theirs'); git('switch', '-q', 'work');
  assert.deepEqual(await run(), { status: 0, stdout: '', stderr: '' });
});

test('names the one other folder with the command to run, and keeps stdout and the exit code', async () => {
  write('app', '2.0.0'); git('commit', '-qam', 'app');
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stdout], [0, '']);
  assert.equal(stderr, 'Not checked: this branch also changes the lockfile in app. Run `ringosec new app --base main`\n');
  assert.equal((await run('app')).stderr, '', 'a folder does not name itself');
});

test('two folders: names the first and counts the rest, not committed yet counts too', async () => {
  write('app', '2.0.0'); write("it's here", '2.0.0');
  assert.equal((await run()).stderr, 'Not checked: this branch also changes the lockfile in app and 1 more folder. Run `ringosec new app --base main`\n');
});

test('a folder the branch adds is named, and its name is safe to paste', async () => {
  write('a b;$(x)', '1.0.0'); git('add', '.'); git('commit', '-qm', 'new');
  assert.match((await run()).stderr, /Run `ringosec new 'a b;\$\(x\)' --base main`\n$/);
});

test('a folder whose lockfile the branch deletes is not named', async () => {
  git('rm', '-q', 'app/package-lock.json'); git('commit', '-qm', 'gone');
  assert.equal((await run()).stderr, '');
});

test('no lockfile in this folder: names the changed folder below, counts the rest, and still exits 2', async () => {
  git('rm', '-q', 'package-lock.json'); git('commit', '-qm', 'no root'); git('branch', '-f', 'main');
  const plain = await run();
  assert.equal(plain.status, 2);
  assert.match(plain.stderr, /^ringosec: no package-lock\.json in [^`]*\n$/, 'nothing changed below: the text stays as it was');
  write("it's here", '2.0.0');
  const one = await run();
  assert.deepEqual([one.status, one.stdout], [2, '']);
  assert.equal(one.stderr, `${plain.stderr.trimEnd()}. This branch changes the lockfile in it's here. Run \`ringosec new 'it'\\''s here' --base main\`\n`);
  write('app', '2.0.0');
  assert.match((await run()).stderr, /in app and 1 more folder\. Run `ringosec new app --base main`\n$/);
  assert.equal((await run('.', 'no-such-ref')).stderr, plain.stderr, 'a base git does not know keeps the plain error');
});

test('a workspace member with no lockfile names the root whose lockfile covers it', async () => {
  const lock = { lockfileVersion: 3, packages: { '': { workspaces: ['packages/*'] }, 'packages/web': { name: 'web' }, 'node_modules/web': { resolved: 'packages/web', link: true } } };
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
  for (const folder of ['packages/web', 'packages/other']) { mkdirSync(join(dir, folder), { recursive: true }); writeFileSync(join(dir, folder, 'package.json'), '{}'); }
  git('add', '.'); git('commit', '-qm', 'workspace');
  const member = await run('packages/web');
  assert.equal(member.status, 2);
  assert.match(member.stderr, /\. Run `ringosec new \. --base main`: the lockfile there covers this workspace\n$/);
  assert.doesNotMatch((await run('packages/other')).stderr, /Run `/, 'a folder the root does not cover gets no command');
});

test('a path that is not there, such as a branch name, is named', async () => {
  const r = await run('nosuch');
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr, 'ringosec: there is no folder nosuch. To name a branch, use --base\n');
});
