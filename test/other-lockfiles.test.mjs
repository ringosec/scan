// A scan reads one lockfile. When other folders have their own, it says so and never prints an unlimited "clean".
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
const lock = (...names) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) } });
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'other-lockfiles-'));
  made.push(dir);
  for (const [name, body] of Object.entries({ 'a.js': 'export const a = 1;\n', ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A', '-f'], { cwd: dir });
  return dir;
}

let server, url;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: q.package.name === 'bad' ? [{ id: 'bad' }] : [] })) }));
    res.end(JSON.stringify({ id: 'bad', summary: 'bad', affected: [{ package: { ecosystem: 'npm', name: 'bad' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const scan = (cwd, ...args) => new Promise((done) => execFile('node', [CLI, 'scan', '.', ...args],
  { cwd, env: { ...process.env, RINGOSEC_OSV_URL: url }, timeout: 60_000 },
  (err, stdout) => done({ code: err ? err.code : 0, stdout })));

test('a clean root does not hide web/', async () => {
  const dir = repo({ 'package-lock.json': lock('fine'), 'web/package-lock.json': lock('bad') });
  const r = await scan(dir);
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /1 other folder has its own lockfile, which this scan did not check:\n {4}web {2}run `ringosec scan web`\n/);
  assert.match(r.stdout, /^clean: no code findings and no known advisories \(1 other folder was not checked\)$/m);
  assert.match(r.stdout.trimEnd().split('\n').at(-1), /^Next: run `ringosec scan web` to check the dependencies there\.$/);
});

test('advisories at the root: the other folders are named too', async () => {
  const r = await scan(repo({ 'package-lock.json': lock('bad'), 'web/package-lock.json': lock('fine'), 'api/package.json': '{}', 'api/yarn.lock': '# yarn lockfile v1\n' }));
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /2 other folders have their own lockfile, which this scan did not check:\n {4}api {2}run `ringosec scan api`\n {4}web {2}run `ringosec scan web`\n/);
  assert.match(r.stdout, /^Next: upgrade the packages above/m);
});

test('a lockfile we cannot read is named without a command that would fail', async () => {
  const r = await scan(repo({ 'package-lock.json': lock('fine'), 'old/package-lock.json': '{"lockfileVersion":1}' }));
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /\n {4}old {2}this lockfile cannot be read\n/);
  assert.match(r.stdout, /^clean: .* \(1 other folder was not checked\)$/m);
  assert.doesNotMatch(r.stdout, /ringosec scan old/);
});

test('a long list is cut, and says so', async () => {
  const files = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`p${String(i).padStart(2, '0')}/package-lock.json`, lock('fine')]));
  const r = await scan(repo({ 'package-lock.json': lock('fine'), ...files }));
  assert.match(r.stdout, /23 other folders have/);
  assert.match(r.stdout, /run `ringosec scan p19`\n {4}and 3 more; list them all with `git ls-files \| grep -E '\/\(package-lock\\\.json\|npm-shrinkwrap\\\.json\|pnpm-lock\\\.yaml\|yarn\\\.lock\)\$'`\n/);
  assert.doesNotMatch(r.stdout, /scan p20/);
});

test('one lockfile, or a copy in node_modules: the plain clean line', async () => {
  const r = await scan(repo({ 'package-lock.json': lock('fine'), 'web/node_modules/x/yarn.lock': '# yarn lockfile v1\n' }));
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /^clean: no code findings and no known advisories$/m);
  assert.doesNotMatch(r.stdout, /other folder/);
});

test('--json does not change', async () => {
  const one = await scan(repo({ 'package-lock.json': lock('bad') }), '--json');
  const two = await scan(repo({ 'package-lock.json': lock('bad'), 'web/package-lock.json': lock('fine') }), '--json');
  assert.equal(two.stdout, one.stdout);
});
