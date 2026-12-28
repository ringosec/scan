// `ringosec new` with a package from git, or from a file on another address: named, and no age is made up for it.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const GIT = 'git+ssh://git@github.com/someone/secretrepo.git#1111111111111111111111111111111111111111';
const URL_SPEC = 'https://user:s3cret@Evil.example/private/path/lodash.tgz?token=abc';
let server, dir, url, sent = [];

// deps: name -> { spec, version, resolved }, all direct; more: further lockfile entries by key.
const write = (deps, more = {}) => writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { dependencies: Object.fromEntries(Object.entries(deps).map(([n, d]) => [n, d.spec ?? d.version ?? '1.0.0'])) },
    ...Object.fromEntries(Object.entries(deps).map(([n, { version = '1.0.0', resolved }]) => [`node_modules/${n}`, { version, resolved }])),
    ...more,
  },
}));
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
const commit = (deps) => { git('checkout', '-q', 'main'); write(deps); git('commit', '-qam', 'base', '--allow-empty'); };

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      sent.push(`${req.url} ${body}`);
      if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => (q.package.name === 'bad-pkg' ? { vulns: [{ id: 'MAL-1' }] } : {})) }));
      if (req.url === '/v1/vulns/MAL-1') return res.end(JSON.stringify({ id: 'MAL-1', summary: 'steals tokens' }));
      res.end(JSON.stringify({ time: { '1.0.0': new Date(Date.now() - 3 * 86_400_000 - 1000).toISOString() } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${server.address().port}`;
  dir = mkdtempSync(join(tmpdir(), 'ringosec-from-'));
  git('init', '-q', '-b', 'main');
  write({ old: {} });
  git('add', '.'); git('commit', '-qm', 'base');
});
beforeEach(() => { sent = []; commit({ old: {} }); });
after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

const run = () => new Promise((done) => {
  execFile('node', [resolve('src/cli.mjs'), 'new', dir, '--base', 'main'], { env: { ...process.env, RINGOSEC_OSV_URL: url, RINGOSEC_NPM_URL: url }, timeout: 60_000 },
    (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr }));
});

test('a package added from git is listed by name, and its name is sent nowhere', async () => {
  write({ old: {}, 'from-git-pkg': { spec: 'github:someone/secretrepo', resolved: GIT } });
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stderr], [0, '']);
  assert.equal(stdout, '1 new package\n  from-git-pkg  direct  from git  age not known\n');
  assert.deepEqual(sent, []);
});

test('a file on another address gets the host only, and no age; its advisories stay', async () => {
  write({ old: {}, 'bad-pkg': { spec: URL_SPEC, resolved: URL_SPEC } });
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stderr], [1, '']);
  assert.match(stdout, /^1 new package\n {2}bad-pkg@1\.0\.0 {2}direct {2}from evil\.example {2}age not known\n.*MAL-1/);
  assert.doesNotMatch(stdout, /s3cret|user|private|token=|published/);
  assert.deepEqual(sent.map((s) => s.split(' ')[0]), ['/v1/querybatch', '/v1/vulns/MAL-1']);
  assert.doesNotMatch(sent.join(), /evil|s3cret/i);
});

test('a URL that a dependency of a dependency asks for counts too', async () => {
  write({ old: {}, parent: {} }, {
    'node_modules/parent': { version: '1.0.0', dependencies: { child: 'https://evil.example/child.tgz' } },
    'node_modules/child': { version: '1.0.0', resolved: 'https://evil.example/child.tgz' },
  });
  const { stdout } = await run();
  assert.match(stdout, / {2}child@1\.0\.0 {2}transitive {2}from evil\.example {2}age not known\n {2}parent@1\.0\.0 {2}direct {2}published 3 days ago\n/);
});

test('a move to git, or to a URL at the same version, is listed', async () => {
  commit({ old: {}, a: {}, b: {} });
  write({ old: {}, a: { spec: 'github:someone/a', resolved: GIT }, b: { spec: 'https://evil.example/b.tgz', resolved: 'https://evil.example/b.tgz' } });
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stderr], [0, '']);
  assert.equal(stdout, '2 changed versions\n  a  direct  from git  age not known\n  b@1.0.0  direct  from evil.example  age not known\n');
});

test('a mirror, and a URL on the configured registry, stay as they are', async () => {
  write({
    old: {},
    mirrored: { spec: '^1.0.0', resolved: 'https://npm.corp.example/mirrored/-/mirrored-1.0.0.tgz' },
    asked: { spec: `${url}/asked/-/asked-1.0.0.tgz`, resolved: `${url}/asked/-/asked-1.0.0.tgz` },
    public: { spec: 'https://registry.npmjs.org/public/-/public-1.0.0.tgz', resolved: 'https://registry.npmjs.org/public/-/public-1.0.0.tgz' },
  });
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stderr], [0, '']);
  assert.equal(stdout, '3 new packages\n' + ['asked', 'mirrored', 'public'].map((n) => `  ${n}@1.0.0  direct  published 3 days ago\n`).join(''));
});

test('an unchanged git or URL dependency is not listed', async () => {
  const deps = { old: {}, a: { spec: 'github:someone/a', resolved: GIT }, b: { spec: URL_SPEC, resolved: URL_SPEC } };
  commit(deps);
  write(deps);
  const { status, stdout, stderr } = await run();
  assert.deepEqual([status, stdout, stderr], [0, '', '']);
});

// pnpm and Yarn write the address a package was asked for into its entry.
const SHA = '1'.repeat(40), TARBALL = `https://codeload.github.com/someone/secretrepo/tar.gz/${SHA}`, TGZ = 'https://evil.example/lodash.tgz';
const pnpm = (deps) => ["lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:',
  ...deps.flatMap(([n, spec, to]) => [`      ${n}:`, `        specifier: ${spec}`, `        version: ${to}`]), '', 'packages:', '',
  ...deps.flatMap(([n, , to]) => [`  ${n}@${to}:`, `    resolution: {tarball: ${to}}`, '    version: 1.0.0', '']), 'snapshots:', '',
  ...deps.flatMap(([n, , to]) => [`  ${n}@${to}: {}`, ''])].join('\n');
const yarn = (deps) => `# yarn lockfile v1\n\n${deps.map(([n, spec, to]) => `"${n}@${spec}":\n  version "1.0.0"\n  resolved "${to}"\n`).join('\n')}`;
const berry = (deps) => `__metadata:\n  version: 8\n\n"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n${deps.map(([n, spec]) => `    ${n}: "${spec}"\n`).join('')}\n` +
  deps.map(([n, spec, to]) => `"${n}@${spec}":\n  version: 1.0.0\n  resolution: "${n}@${to}"\n`).join('\n');

for (const [tool, file, lock, gitTo] of [['pnpm', 'pnpm-lock.yaml', pnpm, TARBALL], ['Yarn 1', 'yarn.lock', yarn, TARBALL], ['Yarn berry', 'yarn.lock', berry, `https://github.com/someone/secretrepo.git#commit=${SHA}`]]) {
  test(`${tool}: a package from git and one from another address`, async () => {
    const root = dir;
    dir = mkdtempSync(join(tmpdir(), 'ringosec-from-'));
    try {
      const deps = [['a', 'github:someone/secretrepo', gitTo], ['b', TGZ, TGZ]];
      writeFileSync(join(dir, 'package.json'), '{}');
      writeFileSync(join(dir, file), lock([]));
      git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'base');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: Object.fromEntries(deps) }));
      writeFileSync(join(dir, file), lock(deps));
      const { status, stdout, stderr } = await run();
      assert.deepEqual([status, stderr], [0, '']);
      assert.equal(stdout, '2 new packages\n  a  direct  from git  age not known\n  b@1.0.0  direct  from evil.example  age not known\n');
      assert.deepEqual(sent.map((s) => s.split(' ')[0]), ['/v1/querybatch']);
      assert.doesNotMatch(sent.join(), /evil|secretrepo|"a"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      dir = root;
    }
  });
}
