// `ringosec new --base <ref>`, with one local server standing in for OSV and the npm registry.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const lock = (deps) => JSON.stringify({
  lockfileVersion: 3,
  packages: { '': { dependencies: deps }, ...Object.fromEntries(Object.entries(deps).map(([n, version]) => [`node_modules/${n}`, { version }])) },
});
const DAY = 86_400_000;
let server, dir, down = false, ci = '';
const asked = [];
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
const write = (deps) => writeFileSync(join(dir, 'package-lock.json'), lock(deps));

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const url = decodeURIComponent(req.url);
      if (url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => (q.package.name === 'planted' ? { vulns: [{ id: 'ADV-1' }] } : {})) }));
      if (url === '/v1/vulns/ADV-1') return res.end(JSON.stringify({ id: 'ADV-1', database_specific: { severity: 'HIGH' }, summary: 'bad\u001b[31m thing' }));
      asked.push(url);
      if (down) { res.statusCode = 503; return res.end('{}'); }
      if (url === '/private') { res.statusCode = 404; return res.end('{}'); }
      res.end(JSON.stringify({ time: { '1.0.0': new Date(Date.now() - 3 * DAY - 1000).toISOString() } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  dir = mkdtempSync(join(tmpdir(), 'ringosec-new-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  write({ old: '1.0.0' });
  mkdirSync(join(dir, 'app')); writeFileSync(join(dir, 'app/package-lock.json'), lock({ inner: '1.0.0' }));
  git('add', '.'); git('commit', '-qm', 'base');
});
after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

// GITHUB_ACTIONS changes one message, so a case sets it itself: GitHub's run must see what a laptop sees.
const runIn = (path, ...args) => new Promise((done) => {
  const url = `http://127.0.0.1:${server.address().port}`;
  execFile('node', [resolve('src/cli.mjs'), 'new', path, ...args], { env: { ...process.env, GITHUB_ACTIONS: ci, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url }, timeout: 60_000 },
    (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr }));
});
const run = (...args) => runIn(dir, ...args);

test('says nothing when no package was added, also when one was upgraded', async () => {
  write({ old: '2.0.0' });
  assert.deepEqual(await run('--base', 'main'), { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(asked, []);
  // A project in a subfolder is compared with its own lockfile, not the one at the root.
  assert.deepEqual(await runIn(join(dir, 'app'), '--base', 'main'), { status: 0, stdout: '', stderr: '' });
});

test('lists a new package with its age, and catches a planted advisory', async () => {
  write({ old: '1.0.0', fine: '1.0.0' });
  const fine = await run('--base', 'main');
  assert.equal(fine.status, 0, fine.stderr);
  assert.match(fine.stdout, /^1 new package\n {2}fine@1\.0\.0 {2}direct {2}published 3 days ago\n$/);

  write({ old: '1.0.0', planted: '1.0.0', '@a/scoped': '1.0.0', private: '1.0.0' });
  const { status, stdout, stderr } = await run('--base', 'main');
  assert.equal(status, 1, stderr);
  assert.match(stdout, /^3 new packages\n/);
  assert.match(stdout, /planted@1\.0\.0.*\n {4}HIGH {2}ADV-1 {2}no fixed version {2}bad/);
  assert.match(stdout, /private@1\.0\.0 {2}direct {2}age unknown/);
  assert.ok(asked.includes('/@a/scoped'));
  assert.ok(!stdout.includes('\u001b'));
  assert.doesNotMatch(stdout, /old@/);
});

test('compares with where the branch started, not with what the base became', async () => {
  write({ old: '1.0.0' });
  git('switch', '-qc', 'later'); write({ other: '1.0.0' });
  git('commit', '-qam', 'base drops old'); git('switch', '-q', 'main');
  assert.deepEqual(await run('--base', 'later'), { status: 0, stdout: '', stderr: '' });
});

test('exits 2 when it could not compare or look up, and never reads as clean', async () => {
  write({ old: '1.0.0', fine: '1.0.0' });
  const none = await run();
  assert.equal(none.status, 2); assert.match(none.stderr, /--base/);
  const option = await run('--base=--output=x');
  assert.equal(option.status, 2);
  down = true;
  const offline = await run('--base', 'main');
  down = false;
  assert.equal(offline.status, 2); assert.match(offline.stderr, /npm registry/);
});

test('a base git does not know: one line, and CI advice only in GitHub Actions', async () => {
  assert.deepEqual(await run('--base', 'no-such-ref'), { status: 2, stdout: '', stderr: 'ringosec: git does not know "no-such-ref"; check the name, or run `git fetch`\n' });
  ci = 'true';
  const there = await run('--base', 'no-such-ref');
  ci = '';
  assert.equal(there.status, 2);
  assert.match(there.stderr, /^ringosec: git does not know "no-such-ref".*In GitHub Actions, set `fetch-depth: 0`.*\n$/);
});

test('no commit yet, and no shared commit with or without a shallow clone', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'ringosec-start-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const at = join(tmp, 'repo'), shallow = join(tmp, 'shallow');
  const g = (...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '-b', 'main', at]);
  writeFileSync(join(at, 'package-lock.json'), lock({}));
  assert.equal((await runIn(at, '--base', 'main')).stderr, 'ringosec: there is no commit yet, so there is no branch to compare\n');

  g('add', '.'); g('commit', '-qm', 'base');
  g('switch', '-qc', 'side'); g('commit', '-qm', 'side', '--allow-empty');
  g('switch', '-q', 'main'); g('commit', '-qm', 'main', '--allow-empty');
  execFileSync('git', ['clone', '-q', '--depth', '1', '--no-single-branch', pathToFileURL(at).href, shallow], { stdio: 'pipe' });
  assert.match((await runIn(shallow, '--base', 'origin/side')).stderr, /^ringosec: git found no common commit for "origin\/side" and HEAD\..*fetch-depth: 0.*\n$/);

  g('switch', '-q', '--orphan', 'alone'); // removes the lockfile, and a missing one is reported first
  writeFileSync(join(at, 'package-lock.json'), lock({}));
  g('add', '.'); g('commit', '-qm', 'alone');
  assert.equal((await runIn(at, '--base', 'main')).stderr, 'ringosec: git found no common commit for "main" and HEAD\n');
});

test('yarn.lock with a workspace: only the added package is listed', async () => {
  const at = join(dir, 'yarn');
  const save = (deps) => {
    mkdirSync(join(at, 'packages/lib'), { recursive: true });
    writeFileSync(join(at, 'package.json'), JSON.stringify({ name: 'app', private: true, workspaces: ['packages/*'], dependencies: { lib: '1.0.0', ...deps } }));
    writeFileSync(join(at, 'packages/lib/package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', dependencies: { old: '1.0.0' } }));
    writeFileSync(join(at, 'yarn.lock'), `# yarn lockfile v1\n\n${['old', ...Object.keys(deps)].map((n) => `\n${n}@1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/${n}/-/${n}-1.0.0.tgz#a"\n`).join('')}`);
  };
  git('switch', '-qc', 'yarn'); save({});
  git('add', 'yarn'); git('commit', '-qm', 'yarn project');
  assert.deepEqual(await runIn(at, '--base', 'yarn'), { status: 0, stdout: '', stderr: '' });
  save({ fine: '1.0.0' });
  const { status, stdout, stderr } = await runIn(at, '--base', 'yarn');
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^1 new package\n {2}fine@1\.0\.0 {2}direct /);
});
