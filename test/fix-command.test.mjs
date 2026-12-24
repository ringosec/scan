// `ringosec fix`: the weekly plan, written to the current folder. Real git repos in tmp; the registry and
// OSV are on 127.0.0.1.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';

const load = () => import('../src/fix/command.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'fix-command-'));
const NOW = new Date('2026-06-01T00:00:00Z');
let base;
let server;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') {
      return send({ results: JSON.parse(body).queries.map((q) => (q.version === '1.0.0' ? { vulns: [{ id: `GHSA-${q.package.name}` }] } : {})) });
    }
    const name = req.url.split('/').pop().replace('GHSA-', '');
    if (req.url.startsWith('/v1/vulns/')) {
      const events = [{ introduced: '0' }, ...(name === 'old' ? [] : [{ fixed: '1.0.1' }])];
      return send({ id: `GHSA-${name}`, affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events }] }] });
    }
    const versions = ['1.0.0', '1.0.1'];
    send({ name, 'dist-tags': { latest: '1.0.1' }, time: Object.fromEntries(versions.map((v) => [v, '2026-01-01T00:00:00.000Z'])),
      versions: Object.fromEntries(versions.map((v) => [v, { name, version: v, dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(name + v).digest('base64')}` } }])) });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); rmSync(tmp, { recursive: true, force: true }); });

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
function app(prefix = '') {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  const dependencies = { alpha: '^1.0.0', beta: '^1.0.0', old: '^1.0.0' };
  const files = {
    'package.json': { name: 'app', version: '1.0.0', dependencies },
    'package-lock.json': { name: 'app', version: '1.0.0', lockfileVersion: 3, packages: {
      '': { name: 'app', version: '1.0.0', dependencies },
      ...Object.fromEntries(Object.keys(dependencies).map((n) => [`node_modules/${n}`, { version: '1.0.0' }])),
    } },
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, prefix, file)), { recursive: true });
    writeFileSync(join(dir, prefix, file), json(content));
  }
  writeFileSync(join(dir, 'other.txt'), 'x\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'start');
  return dir;
}
const options = () => ({ registry: base, osv: base, now: NOW, cache: mkdtempSync(join(tmp, 'cache-')) });
const changed = (dir) => git(dir, 'status', '--porcelain').split('\n').filter(Boolean).map((l) => l.slice(3)).sort();
const read = (dir) => ['package.json', 'package-lock.json'].map((f) => readFileSync(join(dir, f), 'utf8'));

for (const prefix of ['', 'sub']) {
  test(`writes the weekly plan's files and no others${prefix && ', in a subfolder'}`, { timeout: 180_000 }, async () => {
    const { fix } = await load();
    const dir = app(prefix);
    const { plan } = await planFix({ repo: dir, path: prefix || '.', ...options() });
    const { code, out } = await fix(join(dir, prefix), options());
    assert.equal(code, 0, out);
    assert.deepEqual(changed(dir), Object.keys(plan.group).sort());
    for (const [file, content] of Object.entries(plan.group)) assert.equal(readFileSync(join(dir, file), 'utf8'), content);
    for (const u of plan.upgrades) assert.match(out, new RegExp(`${u.name}.* 1\\.0\\.0 → 1\\.0\\.1`));
    assert.match(out, /old.*no fixed version is published/);
    assert.match(out, /not tested/i);
    assert.match(out, /npm ci/);
    assert.ok(!existsSync(join(dir, prefix, 'node_modules')), 'installed nothing');
  });
}

test('refuses when either file has uncommitted changes, and leaves them alone', async () => {
  const { fix } = await load();
  for (const file of ['package.json', 'package-lock.json']) for (const staged of [false, true]) {
    const dir = app();
    writeFileSync(join(dir, file), `${readFileSync(join(dir, file), 'utf8')}\n`);
    if (staged) git(dir, 'add', file);
    const was = read(dir);
    await assert.rejects(fix(dir, options()), new RegExp(`uncommitted changes.*${file}`));
    assert.deepEqual(read(dir), was);
  }
});

test('other uncommitted files do not matter', { timeout: 180_000 }, async () => {
  const { fix } = await load();
  const dir = app();
  writeFileSync(join(dir, 'other.txt'), 'y\n');
  assert.equal((await fix(dir, options())).code, 0);
});

test('refuses an untracked lockfile and a folder that is not in git', async () => {
  const { fix } = await load();
  const dir = app();
  git(dir, 'rm', '-q', '--cached', 'package-lock.json');
  git(dir, 'commit', '-q', '-m', 'untrack');
  await assert.rejects(fix(dir, options()), /uncommitted changes.*package-lock\.json/);
  writeFileSync(join(dir, '.gitignore'), 'package-lock.json\n');
  await assert.rejects(fix(dir, options()), /uncommitted changes.*package-lock\.json/);
  await assert.rejects(fix(mkdtempSync(join(tmp, 'nogit-')), options()), /git repository/);
});

test('a failed resolve leaves both files as they were', async () => {
  const { fix } = await load();
  const dir = app();
  const was = read(dir);
  await assert.rejects(fix(dir, { ...options(), resolveSets: async () => { throw new Error('npm broke'); } }), /npm broke/);
  assert.deepEqual(read(dir), was);
  const none = await fix(dir, { ...options(), resolveSets: async ({ upgrades }) => ({ upgraded: [], group: {}, leaveOneOut: [],
    dropped: upgrades.map(({ name, target }) => ({ name, target, reason: 'peer dependency conflict' })) }) });
  assert.match(none.out, /could not be resolved/);
  assert.match(none.out, /peer dependency conflict/);
  assert.equal(none.code, 1);
  assert.deepEqual(read(dir), was);
});

test('a file that changed while planning is not overwritten', async () => {
  const { fix } = await load();
  const dir = app();
  const edited = '{"name":"mine"}\n';
  await assert.rejects(fix(dir, { ...options(), resolveSets: async ({ upgrades }) => {
    writeFileSync(join(dir, 'package.json'), edited);
    return { upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), group: { 'package-lock.json': 'new\n' }, leaveOneOut: [], dropped: [] };
  } }), /uncommitted changes/);
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), edited);
  assert.notEqual(readFileSync(join(dir, 'package-lock.json'), 'utf8'), 'new\n');
});

test('a write that fails puts the first file back', { skip: process.getuid?.() === 0 }, async () => {
  const { fix } = await load();
  const dir = app();
  const was = read(dir);
  chmodSync(join(dir, 'package-lock.json'), 0o444);
  await assert.rejects(fix(dir, { ...options(), resolveSets: async ({ upgrades }) => ({ upgraded: upgrades.map((u) => ({ ...u, remaining: [] })),
    group: { 'package.json': 'new\n', 'package-lock.json': 'new\n' }, leaveOneOut: [], dropped: [] }) }), /EACCES/);
  assert.deepEqual(read(dir), was);
});

test('the command line: fix is listed, and scan flags are refused', () => {
  const cli = (...args) => { try { return execFileSync('node', ['src/cli.mjs', ...args], { encoding: 'utf8', stdio: 'pipe' }); } catch (e) { return `${e.status} ${e.stderr}`; } };
  assert.match(cli('--help'), /ringosec fix \[path\]/);
  assert.match(cli('fix', '.', '--json'), /^2 ringosec: expected: fix \[path\]/);
});
