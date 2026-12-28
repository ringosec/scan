// `ringosec new` in a folder the branch moved: only what changed is new, not every package.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

let server, dir;
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
const file = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const names = (...more) => [...Array.from({ length: 12 }, (_, i) => `p${i}`), ...more];
const deps = (list) => Object.fromEntries(list.map((n) => [n, '1.0.0']));
const lock = (...more) => JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: deps(names(...more)) }, ...Object.fromEntries(names(...more).map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) } }, null, 2);
const yarn = (...more) => `# yarn lockfile v1\n\n${names(...more).map((n) => `${n}@1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/${n}/-/${n}-1.0.0.tgz"\n`).join('\n')}`;
const run = (path) => new Promise((done) => {
  const url = `http://127.0.0.1:${server.address().port}`;
  const child = spawn('node', [resolve('src/cli.mjs'), 'new', path, '--base', 'main'], { cwd: dir, env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => done({ status, stdout, stderr }));
});
const listed = ({ stdout }) => [...new Set(stdout.match(/\b(p\d+|zebra)\b/g) ?? [])].length;
const FROM = (folder) => `This branch moved the lockfile here from ${folder}: compared with the one there\n`;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => res.end(JSON.stringify(req.url === '/v1/querybatch' ? { results: JSON.parse(body).queries.map(() => ({})) } : { time: { '1.0.0': '2020-01-01T00:00:00Z' } })));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach((t) => {
  dir = mkdtempSync(join(tmpdir(), 'ringosec-moved-'));
  const mine = dir;
  t.after?.(() => rmSync(mine, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  file('web/package-lock.json', lock());
  git('add', '.'); git('commit', '-qm', 'base'); git('switch', '-qc', 'work');
});

test('a folder that only moved lists nothing and says where it came from', async () => {
  mkdirSync(join(dir, 'apps')); git('mv', 'web', 'apps/web'); git('commit', '-qm', 'move');
  assert.deepEqual(await run('apps/web'), { status: 0, stdout: '', stderr: FROM('web') });
});

test('a move plus one package lists that package only', async () => {
  mkdirSync(join(dir, 'apps')); git('mv', 'web', 'apps/web'); file('apps/web/package-lock.json', lock('zebra')); git('commit', '-qam', 'move and add');
  const r = await run('apps/web');
  assert.match(r.stdout, /zebra/);
  assert.equal(listed(r), 1, r.stdout);
});

test('to and from the top folder', async () => {
  git('mv', 'web/package-lock.json', 'package-lock.json'); git('commit', '-qm', 'up'); git('branch', '-f', 'main', 'HEAD~1');
  assert.deepEqual(await run('.'), { status: 0, stdout: '', stderr: FROM('web') });
  git('branch', '-f', 'main', 'HEAD'); mkdirSync(join(dir, 'app')); git('mv', 'package-lock.json', 'app/package-lock.json'); git('commit', '-qm', 'down');
  assert.deepEqual(await run('app'), { status: 0, stdout: '', stderr: FROM('the top folder') });
});

test('a new lockfile, and a copy whose original is still there, list every package', async () => {
  cpSync(join(dir, 'web'), join(dir, 'copy'), { recursive: true }); git('add', '.'); git('commit', '-qm', 'copy');
  const r = await run('copy');
  assert.equal(listed(r), 12);
  assert.doesNotMatch(r.stderr, /moved/);
});

test('yarn.lock: the package.json files of the old folder are read too', async () => {
  file('site/yarn.lock', yarn()); file('site/package.json', JSON.stringify({ dependencies: deps(names()) }));
  git('add', '.'); git('commit', '-qm', 'yarn'); git('branch', '-f', 'main');
  git('mv', 'site', 'moved'); file('moved/yarn.lock', yarn('zebra')); file('moved/package.json', JSON.stringify({ dependencies: deps(names('zebra')) })); git('commit', '-qam', 'move');
  const r = await run('moved');
  assert.equal(listed(r), 1, r.stdout);
  assert.equal(r.stderr, FROM('site'));
});
