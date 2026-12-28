// Planning upgrades for a pnpm project with the real pnpm CLI against a fake registry on 127.0.0.1. No internet.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';
import { resolveUpgrades } from '../src/fix/resolve.mjs';

const run = promisify(execFile);
const NOW = new Date('2026-06-01T00:00:00Z');
const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-05-30T00:00:00.000Z'; // 2 days before NOW
const tmp = mkdtempSync(join(tmpdir(), 'resolve-pnpm-'));
const PNPM = execFileSync('pnpm', ['--version'], { cwd: tmp, encoding: 'utf8' }).trim();
const registry = new Map();
let server, base;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (out, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    const versions = registry.get(name);
    if (!versions) return send({ error: 'Not found' }, 404);
    send({
      name,
      'dist-tags': { latest: Object.keys(versions).at(-1) },
      versions: Object.fromEntries(Object.entries(versions).map(([v, { time, ...manifest }]) => [v, {
        name, version: v, ...manifest,
        dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}` },
      }])),
      time: Object.fromEntries(Object.entries(versions).map(([v, { time }]) => [v, time])),
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.closeAllConnections(); server?.close(); rmSync(tmp, { recursive: true, force: true }); });

const publish = (name, version, manifest = {}, time = OLD) => registry.set(name, { ...registry.get(name), [version]: { time, ...manifest } });
const flags = () => ['--ignore-scripts', `--registry=${base}`, `--store-dir=${join(tmp, 'store')}`, `--cache-dir=${mkdtempSync(join(tmp, 'cache-'))}`,
  '--config.manage-package-manager-versions=false', '--config.pm-on-fail=ignore', '--config.minimum-release-age=0'];
const manifest = (more) => ({ name: 'x', version: '1.0.0', packageManager: `pnpm@${PNPM}`, ...more });

// A repo whose lockfile pnpm (or npm) itself wrote, from what the registry holds right now.
async function repo(pkg, tool = 'pnpm') {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  if (tool === 'npm') await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false', `--registry=${base}`, `--cache=${join(tmp, 'npm')}`], { cwd: dir });
  else await run('pnpm', ['install', '--lockfile-only', '--ignore-pnpmfile', ...flags()], { cwd: dir });
  return dir;
}
const snapshot = (dir) => Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
async function resolve(dir, upgrades) {
  const was = snapshot(dir);
  const out = await resolveUpgrades({ repo: dir, upgrades, registry: base, osv: base, now: NOW, pnpm: true });
  assert.deepEqual(snapshot(dir), was, 'the given repo folder changed');
  return out;
}
const up = (name, target, direct = true) => ({ name, target, direct });

test('the same project gets the same upgrades on pnpm and npm, and pnpm accepts the new lockfile', async () => {
  publish('a', '1.0.0'); publish('par', '1.0.0', { dependencies: { kid: '^1.0.0' } }); publish('kid', '1.0.0');
  const pkg = manifest({ dependencies: { a: '~1.0.0', par: '^1.0.0' } });
  const [p, n] = await Promise.all([repo(pkg), repo(pkg, 'npm')]);
  publish('a', '1.0.1'); publish('kid', '1.0.1'); publish('kid', '1.0.2', {}, NEW);
  const upgrades = [up('a', '1.0.1'), up('kid', '1.0.1', false)];
  const [pnpm, npm] = await Promise.all([resolve(p, upgrades), resolve(n, upgrades)]);
  assert.deepEqual(pnpm.upgraded, npm.upgraded);
  assert.equal(pnpm.upgraded.length, 2);
  assert.deepEqual(pnpm.dropped, []);
  assert.equal(pnpm.leaveOneOut.length, npm.leaveOneOut.length);
  assert.equal(pnpm.group['package.json'], npm.group['package.json']);
  assert.match(pnpm.group['package.json'], /"a": "~1\.0\.1"/);
  assert.match(pnpm.group['pnpm-lock.yaml'], /^ {2}kid@1\.0\.1:/m); // not 1.0.2, published 2 days ago
  for (const [f, text] of Object.entries(pnpm.group)) writeFileSync(join(p, f), text);
  await run('pnpm', ['install', '--frozen-lockfile', '--lockfile-only', ...flags()], { cwd: p });
});

test('an upgrade that is too new, breaks a peer or needs git is dropped with a reason, and the rest stays', async () => {
  publish('host', '1.0.0'); publish('plug', '1.0.0', { peerDependencies: { host: '^1.0.0' } });
  publish('b', '1.0.0'); publish('c', '1.0.0'); publish('d', '1.0.0');
  const dir = await repo(manifest({ dependencies: { host: '1.0.0', plug: '^1.0.0', b: '^1.0.0', c: '^1.0.0', d: '^1.0.0' } }));
  publish('b', '1.0.1', {}, NEW); publish('c', '1.0.1', { dependencies: { g: `git+${base}/x.git` } });
  publish('d', '1.0.1', { peerDependencies: { host: '^3.0.0' } }); publish('plug', '1.0.1', { peerDependencies: { host: '^1.0.0' } });
  const out = await resolve(dir, [up('b', '1.0.1'), up('c', '1.0.1'), up('d', '1.0.1'), up('plug', '1.0.1')]);
  assert.deepEqual(out.upgraded.map((u) => u.name), ['plug']);
  const why = Object.fromEntries(out.dropped.map((d) => [d.name, d.reason]));
  assert.match(why.b, /less than 7 days/);
  assert.match(why.c, /git dependency/);
  assert.match(why.d, /peer dependency conflict/);
});

test('a peer that was already broken does not stop other upgrades', async () => {
  publish('host', '2.0.0'); publish('old', '1.0.0', { peerDependencies: { host: '^1.0.0' } }); publish('e', '1.0.0');
  const dir = await repo(manifest({ dependencies: { host: '2.0.0', old: '1.0.0', e: '^1.0.0' } }));
  publish('e', '1.0.1');
  assert.deepEqual((await resolve(dir, [up('e', '1.0.1')])).upgraded.map((u) => u.name), ['e']);
});

test('what it does not support stops with a reason, and .pnpmfile.cjs never runs', async () => {
  publish('f', '1.0.0');
  const good = await repo(manifest({ dependencies: { f: '^1.0.0' } }));
  publish('f', '1.0.1');
  const refuse = async (change, reason) => {
    const dir = mkdtempSync(join(tmp, 'bad-'));
    cpSync(good, dir, { recursive: true });
    change(dir);
    await assert.rejects(resolve(dir, [up('f', '1.0.1')]), reason);
  };
  const marker = join(tmp, 'ran');
  await refuse((d) => writeFileSync(join(d, '.pnpmfile.cjs'), `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`), /\.pnpmfile\.cjs/);
  assert.equal(existsSync(marker), false);
  await refuse((d) => writeFileSync(join(d, 'pnpm-workspace.yaml'), 'packages: [a]\n'), /pnpm-workspace\.yaml/);
  const edit = (more) => (d) => writeFileSync(join(d, 'package.json'), JSON.stringify({ ...manifest({ dependencies: { f: '^1.0.0' } }), ...more }));
  await refuse(edit({ packageManager: undefined }), /packageManager/);
  await refuse(edit({ packageManager: 'pnpm@https://example.com/x.tgz' }), /packageManager/);
  await refuse(edit({ packageManager: 'pnpm@10.99.99' }), /pnpm 10\.99\.99 is not installed/);
  await refuse(edit({ pnpm: { patchedDependencies: { f: 'x.patch' } } }), /patchedDependencies/);
  await refuse(edit({ pnpm: { overrides: { f: 'github:x/f' } } }), /git or file/);
});

test('planFix plans pnpm only when asked, so the workflow still stops on it', async () => {
  publish('h', '1.0.0');
  const dir = await repo(manifest({ dependencies: { h: '^1.0.0' } }));
  publish('h', '1.0.1');
  const lookup = async () => [{ package: 'h', version: '1.0.0', id: 'GHSA-1', severity: 'high', fixed: '1.0.1', relation: 'direct' }];
  const input = { repo: dir, registry: base, osv: base, now: NOW, lookup };
  await assert.rejects(planFix(input), /npm only for now/);
  const { plan } = await planFix({ ...input, pnpm: true });
  assert.deepEqual(Object.keys(plan.group).sort(), ['package.json', 'pnpm-lock.yaml']);
});
