// pnpm-lock.yaml in `ringosec scan`, with a local OSV stub. The pnpm text is what pnpm 12.29 writes, shortened.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readLockfile } from '../src/advisories.mjs';
import { planFix } from '../src/fix/plan.mjs';

const PNPM = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    dependencies:
      a:
        specifier: workspace:*
        version: link:packages/a
      is-odd:
        specifier: github:jonschlinkert/is-odd#3.0.1
        version: https://codeload.github.com/jonschlinkert/is-odd/tar.gz/a80ee0d
      mm:
        specifier: npm:minimist@1.2.5
        version: minimist@1.2.5
      react-dom:
        specifier: 18.2.0
        version: 18.2.0(react@18.2.0)
    devDependencies:
      '@babel/code-frame':
        specifier: 7.12.11
        version: 7.12.11

  packages/a:
    dependencies:
      loc:
        specifier: file:../../loc
        version: file:loc
      minimist:
        specifier: 1.2.0
        version: 1.2.0

packages:

  '@babel/code-frame@7.12.11':
    resolution: {integrity: sha512-Zt1y}

  is-odd@https://codeload.github.com/jonschlinkert/is-odd/tar.gz/a80ee0d:
    resolution: {gitHosted: true, integrity: sha512-pXJH, tarball: https://codeload.github.com/jonschlinkert/is-odd/tar.gz/a80ee0d}
    version: 3.0.1
    engines: {node: '>=4'}

  js-tokens@4.0.0:
    resolution: {integrity: sha512-RdJU}

  loc@file:loc:
    resolution: {directory: loc, type: directory}

  minimist@1.2.0:
    resolution: {integrity: sha512-7Wl}

  minimist@1.2.5:
    resolution: {integrity: sha512-FM9n}

  react-dom@18.2.0:
    resolution: {integrity: sha512-6IMT}
    peerDependencies:
      react: ^18.2.0

  tar@https://example.com/tar-2.0.0.tgz:
    resolution: {integrity: sha512-aaaa, tarball: https://example.com/tar-2.0.0.tgz}
    version: 2.0.0

snapshots:

  '@babel/code-frame@7.12.11':
    dependencies:
      js-tokens: 4.0.0

  react-dom@18.2.0(react@18.2.0):
    dependencies:
      js-tokens: 4.0.0
`;
// With "packageManager" in package.json, pnpm puts its own packages in a first document.
const OWN = `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.29.0
        version: 12.29.0

packages:

  pnpm@12.29.0:
    resolution: {integrity: sha512-bbbb}

snapshots:

  pnpm@12.29.0: {}

---
`;
const NPM = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { workspaces: ['packages/*'], dependencies: { 'is-odd': 'github:jonschlinkert/is-odd#3.0.1', mm: 'npm:minimist@1.2.5', 'react-dom': '18.2.0' }, devDependencies: { '@babel/code-frame': '7.12.11' } },
    'packages/a': { version: '1.0.0', dependencies: { loc: 'file:../../loc', minimist: '1.2.0' } },
    'node_modules/a': { resolved: 'packages/a', link: true },
    'node_modules/@babel/code-frame': { version: '7.12.11' },
    'node_modules/is-odd': { version: '3.0.1', resolved: 'git+ssh://git@github.com/jonschlinkert/is-odd.git#a80ee0d' },
    'node_modules/js-tokens': { version: '4.0.0' },
    'node_modules/loc': { version: '1.0.0', resolved: 'file:loc.tgz' },
    'node_modules/minimist': { version: '1.2.0' },
    'node_modules/mm': { name: 'minimist', version: '1.2.5' },
    'node_modules/react-dom': { version: '18.2.0' },
    'node_modules/tar': { version: '2.0.0', resolved: 'https://example.com/tar-2.0.0.tgz' },
  },
});

const made = [];
const folder = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'pnpm-'));
  made.push(dir);
  for (const [name, body] of Object.entries({ 'ok.js': 'export const a = 1;\n', ...files })) writeFileSync(join(dir, name), body);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
};

let server;
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const [, name, version] = /^\/v1\/vulns\/ADV-(.+)-([^-]+)$/.exec(decodeURIComponent(req.url)) ?? [];
      res.end(JSON.stringify(name
        ? { id: `ADV-${name}-${version}`, database_specific: { severity: 'HIGH' }, summary: 's' }
        // Every package has an advisory, so a package that is missed or added shows up.
        : { results: JSON.parse(body).queries.map((q) => ({ vulns: [{ id: `ADV-${q.package.name}-${q.version}` }] })) }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});
after(() => { server.close(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const scan = (files, ...flags) => new Promise((done) => execFile('node', [resolve('src/cli.mjs'), 'scan', folder(files), ...flags],
  { env: { ...process.env, RINGOSEC_OSV_URL: `http://127.0.0.1:${server.address().port}` }, timeout: 60_000 },
  (e, stdout) => done({ status: e?.code ?? 0, stdout })));

test('npm and pnpm lockfiles of one project give the same result', async () => {
  const [npm, pnpm] = await Promise.all([scan({ 'package-lock.json': NPM }, '--json'), scan({ 'pnpm-lock.yaml': PNPM }, '--json')]);
  const [a, b] = [npm, pnpm].map((r) => JSON.parse(r.stdout).dependencies);
  assert.equal(a.checked, 6);
  assert.deepEqual(b, a);
  assert.equal(pnpm.status, 1);
});

test('direct and transitive', () => {
  const { packages } = readLockfile(folder({ 'pnpm-lock.yaml': PNPM }), { pnpm: true });
  assert.deepEqual(packages.filter((p) => !p.direct).map((p) => p.name), ['js-tokens', 'tar']);
});

test("pnpm's own document is not the project's", () => {
  const read = (text) => readLockfile(folder({ 'pnpm-lock.yaml': text }), { pnpm: true });
  assert.deepEqual(read(OWN + PNPM), read(PNPM));
  assert.deepEqual(read((OWN + PNPM).replaceAll('\n', '\r\n')), read(PNPM));
});

test('a project without dependencies', () => {
  const dir = folder({ 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n" });
  assert.deepEqual(readLockfile(dir, { pnpm: true }).packages, []);
});

for (const [name, text, error] of [
  ['an older version', "lockfileVersion: '6.0'\n\npackages:\n\n  /a@1.0.0:\n    dev: false\n", /pnpm-lock\.yaml lockfileVersion 6\.0 is not supported/],
  ['a newer version', "lockfileVersion: '10.0'\n", /pnpm-lock\.yaml lockfileVersion 10\.0 is not supported/],
  ['an empty file', '', /malformed pnpm-lock\.yaml/],
  ['no importers', "lockfileVersion: '9.0'\n", /malformed pnpm-lock\.yaml/],
  ['a merge conflict', PNPM.replace('  js-tokens@4.0.0:', '<<<<<<< HEAD\n  js-tokens@4.0.0:'), /malformed pnpm-lock\.yaml/],
  ['a cut-off file', PNPM.slice(0, PNPM.indexOf('\npackages:')), /malformed pnpm-lock\.yaml/],
  ['a file cut off inside packages', PNPM.slice(0, PNPM.indexOf('\nsnapshots:')), /"snapshots" is missing/],
  ['a package without a version', PNPM.replace('  js-tokens@4.0.0:', '  js-tokens:'), /malformed pnpm-lock\.yaml/],
]) {
  test(`${name} exits 2 with a clear line`, async () => {
    const { status, stdout } = await scan({ 'pnpm-lock.yaml': text });
    assert.equal(status, 2);
    assert.match(stdout, error);
    assert.doesNotMatch(stdout, /npm install --package-lock-only/);
  });
}

test('the weekly fix stays npm only and says so', async () => {
  await assert.rejects(planFix({ repo: folder({ 'pnpm-lock.yaml': PNPM }) }), /the weekly fix is npm only.*pnpm-lock\.yaml/);
});
