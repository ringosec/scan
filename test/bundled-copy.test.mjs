// A package that ships its own copy of a dependency (inBundle in the lockfile): npm cannot change that copy,
// so it must not block the fix for the others, and it must be named. The real npm CLI against a fake
// registry on 127.0.0.1, which serves real tarballs. No internet.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { selectionFor } from '../src/fix/plan.mjs';
import { resolveUpgrades } from '../src/fix/resolve.mjs';

const NOW = new Date('2026-06-01T00:00:00Z');
const OLD = '2026-01-01T00:00:00.000Z';
// npm finds no bundled copy when its cache is behind a symlink, as the macOS temp folder is.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'bundled-copy-test-')));
const registry = new Map(); // name -> { version: { manifest, tgz } }
let server, base;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const [name, , file] = decodeURIComponent(req.url.slice(1).split('?')[0]).split('/');
    const versions = registry.get(name);
    if (!versions) { res.writeHead(404); return res.end('{}'); }
    if (file) return res.end(versions[file.slice(name.length + 1, -4)].tgz);
    const all = Object.keys(versions);
    send({
      name,
      'dist-tags': { latest: all.at(-1) },
      versions: Object.fromEntries(all.map((v) => [v, { ...versions[v].manifest, dist: {
        tarball: `${base}/${name}/-/${name}-${v}.tgz`,
        integrity: `sha512-${createHash('sha512').update(versions[v].tgz).digest('base64')}`,
      } }])),
      time: Object.fromEntries(all.map((v) => [v, OLD])),
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const write = (dir, files) => {
  for (const [file, value] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(value, null, 2));
  }
};

// `inside`: { name: version } copies that the tarball ships in its own node_modules.
function publish(name, version, manifest = {}, inside = {}) {
  const dir = mkdtempSync(join(tmp, 'pack-'));
  const full = { name, version, ...manifest, ...(Object.keys(inside).length && { bundleDependencies: Object.keys(inside) }) };
  write(dir, {
    'package/package.json': full,
    ...Object.fromEntries(Object.entries(inside).map(([n, v]) => [`package/node_modules/${n}/package.json`, { name: n, version: v }])),
  });
  const tgz = execFileSync('tar', ['-czf', '-', '-C', dir, 'package']);
  registry.set(name, { ...registry.get(name), [version]: { manifest: full, tgz } });
}

async function repo(dependencies) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  write(dir, { 'package.json': { name: 'app', version: '1.0.0', dependencies } });
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${base}`, `--cache=${mkdtempSync(join(tmp, 'cache-'))}`], { cwd: dir });
  return dir;
}
const lock = (text) => JSON.parse(text).packages;
const locked = (dir) => lock(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
const run = (dir, name, target) => resolveUpgrades({
  repo: dir, upgrades: [{ name, target, direct: false }], registry: base, osv: base, cache: mkdtempSync(join(tmp, 'cache-')), now: NOW });

// <p>-big ships <p>-leaf 1.0.0; <p>-parent takes any 1.x. 1.0.1 comes out after the lockfile is written.
function packages(p) {
  publish(`${p}-leaf`, '1.0.0');
  publish(`${p}-big`, '2.0.0', { dependencies: { [`${p}-leaf`]: '^1.0.0' } }, { [`${p}-leaf`]: '1.0.0' });
  publish(`${p}-parent`, '1.0.0', { dependencies: { [`${p}-leaf`]: '^1.0.0' } });
}

test('the ordinary copy moves, and the bundled one is named with the package that holds it', { timeout: 180_000 }, async () => {
  packages('mix');
  const dir = await repo({ 'mix-big': '2.0.0', 'mix-parent': '1.0.0' });
  const inside = 'node_modules/mix-big/node_modules/mix-leaf';
  assert.equal(locked(dir)[inside].inBundle, true);
  publish('mix-leaf', '1.0.1');

  const out = await run(dir, 'mix-leaf', '1.0.1');
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(out.upgraded.map((u) => u.remaining), [['1.0.0 inside mix-big']]);
  const now = lock(out.group['package-lock.json']);
  assert.equal(now['node_modules/mix-leaf'].version, '1.0.1');
  assert.equal(now[inside].version, '1.0.0');

  // What the PR says, from the tested lockfile.
  const advisories = [{ id: 'GHSA-aaaa-bbbb-cccc', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'unsure', why: 'w' }];
  const upgrades = [{ name: 'mix-leaf', from: ['1.0.0'], to: '1.0.1', before: ['1.0.0'], verdict: 'unsure', why: 'w', severity: 'HIGH', advisories, remaining: [] }];
  const { body } = prBody(selectionFor({ upgrades, listed: [], warnings: [], leaveOneOut: [], group: out.group }, 0), {});
  assert.match(body, /Older copies still installed after this upgrade: `1\.0\.0 inside mix-big`/);
});

test('every copy is bundled: the reason names the package to upgrade', { timeout: 180_000 }, async () => {
  packages('all');
  const dir = await repo({ 'all-big': '2.0.0' });
  publish('all-leaf', '1.0.1');
  const out = await run(dir, 'all-leaf', '1.0.1');
  assert.deepEqual(out.dropped.map((d) => d.reason), ['it is bundled inside all-big, so all-big has to be upgraded']);
  assert.deepEqual(out.group, {});
});

test('only the bundled copy is old: no upgrade is claimed', { timeout: 180_000 }, async () => {
  packages('new');
  publish('new-leaf', '1.0.1');
  const dir = await repo({ 'new-big': '2.0.0', 'new-parent': '1.0.0' });
  assert.equal(locked(dir)['node_modules/new-leaf'].version, '1.0.1');
  const out = await run(dir, 'new-leaf', '1.0.1');
  assert.deepEqual(out.upgraded, []);
  assert.deepEqual(out.dropped.map((d) => d.reason), ['it is bundled inside new-big, so new-big has to be upgraded']);
});
