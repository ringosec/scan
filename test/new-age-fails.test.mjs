// `ringosec new` when the npm registry fails for some packages: what was already read is still printed.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

let server, dir, asked = {}, fails = {};
const write = (deps) => writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
  lockfileVersion: 3,
  packages: { '': { dependencies: deps }, ...Object.fromEntries(Object.entries(deps).map(([n, version]) => [`node_modules/${n}`, { version }])) },
}));

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => (q.package.name === 'bad-pkg' ? { vulns: [{ id: 'MAL-1' }] } : {})) }));
      if (req.url === '/v1/vulns/MAL-1') return res.end(JSON.stringify({ id: 'MAL-1', summary: 'steals tokens' }));
      const name = req.url.slice(1);
      asked[name] = (asked[name] ?? 0) + 1;
      const status = fails[name]?.[asked[name] - 1];
      if (status) { res.statusCode = status; return res.end('{}'); }
      res.end(JSON.stringify({ time: { '1.0.0': new Date(Date.now() - 3 * 86_400_000 - 1000).toISOString() } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  dir = mkdtempSync(join(tmpdir(), 'ringosec-age-'));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  write({ old: '1.0.0' });
  git('add', '.'); git('commit', '-qm', 'base');
});
beforeEach(() => { asked = {}; fails = {}; });
after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

const run = () => new Promise((done) => {
  const url = `http://127.0.0.1:${server.address().port}`;
  execFile('node', [resolve('src/cli.mjs'), 'new', dir, '--base', 'main'], { env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url }, timeout: 60_000 },
    (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr }));
});

test('malware is named when the registry fails for another package', async () => {
  write({ old: '1.0.0', 'bad-pkg': '1.0.0', 'good-pkg': '1.0.0' });
  fails = { 'good-pkg': [503, 503, 503] };
  const { status, stdout, stderr } = await run();
  assert.equal(status, 2, stderr);
  assert.match(stdout, /bad-pkg@1\.0\.0 {2}direct {2}published 3 days ago\n.*MAL-1/);
  assert.match(stdout, /good-pkg@1\.0\.0 {2}direct {2}age not checked/);
  assert.doesNotMatch(stdout, /not on registry/);
  assert.equal(stderr, 'Age not checked for 1 package: the npm registry did not answer (status 503)\n');
  assert.equal(asked['good-pkg'], 3);
});

test('one failed read is tried again', async () => {
  write({ old: '1.0.0', 'good-pkg': '1.0.0' });
  fails = { 'good-pkg': [503] };
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stderr], [0, '']);
  assert.match(stdout, /good-pkg@1\.0\.0 {2}direct {2}published 3 days ago/);
});

test('a 404 is an answer, not a failure', async () => {
  write({ old: '1.0.0', private: '1.0.0' });
  fails = { private: [404] };
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stderr, asked.private], [0, '', 1]);
  assert.match(stdout, /age unknown \(not on registry\.npmjs\.org\)/);
});

test('a registry that is down is not asked for every package', async () => {
  write({ old: '1.0.0', ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, '1.0.0'])) });
  fails = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, [503, 503, 503]]));
  const { status, stdout, stderr } = await run();
  assert.equal(status, 2);
  assert.equal(stdout.match(/age not checked/g).length, 20);
  assert.match(stderr, /^Age not checked for 20 packages: /);
  assert.equal(Object.keys(asked).length, 8);
});
