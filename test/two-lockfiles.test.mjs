// One folder with more than one lockfile: a leftover package-lock.json must not hide what pnpm-lock.yaml or yarn.lock installs.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
const npm = (...names) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) } }, null, 2);
const pnpm = (...names) => `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
${names.map((n) => `      ${n}:\n        specifier: 1.0.0\n        version: 1.0.0\n`).join('')}
packages:

${names.map((n) => `  ${n}@1.0.0:\n    resolution: {integrity: sha512-x}\n\n`).join('')}snapshots:

${names.map((n) => `  ${n}@1.0.0: {}\n\n`).join('')}`;
const pkg = (packageManager) => JSON.stringify({ name: 'x', ...(packageManager && { packageManager }) });

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' });
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'two-lockfiles-'));
  made.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  return add(dir, { 'a.js': 'export const a = 1;\n', ...files });
}
function add(dir, files) {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-qm', 'x');
  return dir;
}

let server, url;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: q.package.name === 'bad' ? [{ id: 'bad' }] : [] })) }));
    if (!req.url.startsWith('/v1/')) return res.end('{"time":{}}'); // the npm registry
    res.end(JSON.stringify({ id: 'bad', summary: 'bad', affected: [{ package: { ecosystem: 'npm', name: 'bad' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] }] }] }));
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
  (err, stdout, stderr) => done({ code: err ? err.code : 0, stdout, stderr })));

for (const manager of [undefined, 'pnpm@9.1.0']) {
  test(`an old package-lock.json does not hide pnpm-lock.yaml, packageManager ${manager}`, async () => {
    const dir = repo({ 'package.json': pkg(manager), 'package-lock.json': npm(), 'pnpm-lock.yaml': pnpm('bad') });
    const r = await run(dir, 'scan');
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /bad@1\.0\.0/);
    assert.match(r.stdout, manager
      ? /lockfile read: pnpm-lock\.yaml, which packageManager names; not read: package-lock\.json/
      : /lockfiles read: package-lock\.json, pnpm-lock\.yaml/);
    const { dependencies } = JSON.parse((await run(dir, 'scan', '--json')).stdout);
    assert.deepEqual(Object.keys(dependencies), ['ran', 'checked', 'skipped', 'advisories']);
  });

  test(`new sees a package that only pnpm-lock.yaml adds, packageManager ${manager}`, async () => {
    const dir = repo({ 'package.json': pkg(manager), 'package-lock.json': npm(), 'pnpm-lock.yaml': pnpm('fine') });
    git(dir, 'switch', '-qc', 'topic');
    add(dir, { 'pnpm-lock.yaml': pnpm('bad', 'fine') });
    const r = await run(dir, 'new', '--base', 'main');
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /^1 new package\n {2}bad@1\.0\.0/);
  });
}

test('a lockfile that was not read is never called clean', async () => {
  const dir = repo({ 'package.json': pkg('pnpm@9.1.0'), 'package-lock.json': npm('bad'), 'pnpm-lock.yaml': pnpm('fine') });
  const r = await run(dir, 'scan');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /clean/);
  assert.match(r.stdout, /package-lock\.json was not checked/);
  assert.match(r.stdout, /Next: delete package-lock\.json if/);
});

test('a move from npm to pnpm does not make every package new', async () => {
  const dir = repo({ 'package.json': pkg(), 'package-lock.json': npm('fine') });
  git(dir, 'switch', '-qc', 'topic');
  add(dir, { 'package.json': pkg('pnpm@9.1.0'), 'pnpm-lock.yaml': pnpm('fine') });
  assert.equal((await run(dir, 'new', '--base', 'main')).stdout, '');
});

test('SARIF puts the advisory on the lockfile that holds the package', async () => {
  const dir = repo({ 'package.json': pkg(), 'package-lock.json': npm('fine'), 'pnpm-lock.yaml': pnpm('bad') });
  await run(dir, 'scan', '--sarif', 'out.sarif');
  const [result] = JSON.parse(readFileSync(join(dir, 'out.sarif'), 'utf8')).runs.flatMap((r) => r.results);
  assert.equal(result.locations[0].physicalLocation.artifactLocation.uri, 'pnpm-lock.yaml');
});

test('one lockfile: nothing about lockfiles is added to the output', async () => {
  const dir = repo({ 'package.json': pkg('pnpm@9.1.0'), 'package-lock.json': npm('fine') });
  const r = await run(dir, 'scan');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /lockfiles? read/);
  assert.match(r.stdout, /\n\nclean: no code findings and no known advisories\n/);
});
