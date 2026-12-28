// `ringosec new` without --base: the default branch of origin, as this clone knows it, and never a guess.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

let server, top, dir;
const gitAt = (at, ...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const git = (...args) => gitAt(dir, ...args);
const commit = (at, ...names) => {
  writeFileSync(join(at, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) } }));
  gitAt(at, 'add', '-A'); gitAt(at, 'commit', '-q', '-m', 'x');
};
const run = (...args) => new Promise((done) => {
  const url = `http://127.0.0.1:${server.address().port}`;
  const child = spawn('node', [resolve('src/cli.mjs'), 'new', ...args], { cwd: dir, env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => done({ code, stdout, stderr }));
});
/** A clone of a repo whose default branch has this name. */
const clone = (branch) => {
  const from = join(top, 'from');
  execFileSync('git', ['init', '-q', '-b', branch, from]);
  commit(from, 'old');
  dir = join(top, 'clone');
  execFileSync('git', ['clone', '-q', from, dir], { stdio: 'pipe' });
};

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => res.end(JSON.stringify(req.url === '/v1/querybatch'
      ? { results: JSON.parse(body).queries.map(() => ({})) } : { time: { '1.0.0': '2020-01-01T00:00:00.000Z' } })));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { top = mkdtempSync(join(tmpdir(), 'ringosec-default-base-')); });
afterEach(() => rmSync(top, { recursive: true, force: true }));

for (const branch of ['main', 'release/next']) test(`a clone compares with origin/${branch} and says so`, async () => {
  clone(branch); git('switch', '-q', '-c', 'work'); commit(dir, 'old', 'zebra');
  const { code, stdout, stderr } = await run();
  assert.equal(code, 0, stderr);
  assert.match(stdout, /zebra/); assert.doesNotMatch(stdout, /\bold\b/);
  assert.equal(stderr, `Compared with origin/${branch}\n`);
});

test('a local branch called origin/main is not taken for the one on origin', async () => {
  clone('main'); git('switch', '-q', '-c', 'work'); commit(dir, 'old', 'zebra'); git('branch', 'origin/main');
  assert.match((await run()).stdout, /zebra/);
});

for (const on of ['work', 'main']) test(`without origin/HEAD it asks for --base, on ${on}`, async () => {
  clone('main'); git('remote', 'set-head', 'origin', '--delete');
  if (on === 'work') { git('switch', '-q', '-c', 'work'); commit(dir, 'old', 'zebra'); }
  const { code, stdout, stderr } = await run();
  assert.deepEqual([code, stdout], [2, '']);
  assert.match(stderr, /^ringosec: .*`--base origin\/main`/); assert.doesNotMatch(stderr, /usage:/);
});

test('--base still wins, and an empty one is a mistake', async () => {
  clone('main'); git('switch', '-q', '-c', 'work'); commit(dir, 'old', 'zebra');
  assert.deepEqual(await run('--base', 'HEAD'), { code: 0, stdout: '', stderr: '' });
  const empty = await run('--base', '');
  assert.equal(empty.code, 2); assert.match(empty.stderr, /usage: ringosec new /);
});
