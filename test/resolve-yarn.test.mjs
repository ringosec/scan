// Planning upgrades for a Yarn 1 project with the real yarn CLI against a fake registry on 127.0.0.1. No internet.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';
import { resolveUpgrades } from '../src/fix/resolve.mjs';

const run = promisify(execFile);
const NOW = new Date('2026-06-01T00:00:00Z');
const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-05-30T00:00:00.000Z'; // 2 days before NOW
const tmp = mkdtempSync(join(tmpdir(), 'resolve-yarn-'));
const registry = new Map(), tarballs = new Map(), auth = [];
let server, base;

// A .tgz holding only package/package.json, which is all a package manager needs here.
function tgz(manifest) {
  const body = Buffer.from(JSON.stringify(manifest));
  const head = Buffer.alloc(512);
  head.write('package/package.json');
  head.write('0000644\0', 100);
  head.write('0000000\0', 108);
  head.write('0000000\0', 116);
  head.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  head.write('00000000000\0', 136);
  head.write('        0', 148);
  head.write('ustar\x0000', 257);
  head.write(`${head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return gzipSync(Buffer.concat([head, body, Buffer.alloc(1024 + (512 - (body.length % 512)) % 512)]));
}

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (out, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); };
    if (req.headers.authorization) auth.push(req.url);
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    if (tarballs.has(req.url)) return res.end(tarballs.get(req.url));
    const versions = registry.get(decodeURIComponent(req.url.slice(1).split('?')[0]));
    if (!versions) return send({ error: 'Not found' }, 404);
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    send({
      name,
      'dist-tags': { latest: Object.keys(versions).at(-1) },
      versions: Object.fromEntries(Object.entries(versions).map(([v, { time, ...rest }]) => [v, rest])),
      time: Object.fromEntries(Object.entries(versions).map(([v, { time }]) => [v, time])),
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.closeAllConnections(); server?.close(); rmSync(tmp, { recursive: true, force: true }); });

function publish(name, version, more = {}, time = OLD) {
  const manifest = { name, version, ...more };
  const file = tgz(manifest);
  const path = `/${name}/-/${name}-${version}.tgz`;
  tarballs.set(path, file);
  const dist = { tarball: base + path, integrity: `sha512-${createHash('sha512').update(file).digest('base64')}`, shasum: createHash('sha1').update(file).digest('hex') };
  registry.set(name, { ...registry.get(name), [version]: { time, ...manifest, dist } });
}
const manifest = (more) => ({ name: 'x', version: '1.0.0', license: 'MIT', ...more });
const yarn = (cwd, ...args) => run('yarn', [...args, '--ignore-scripts', '--non-interactive', `--registry=${base}`, `--cache-folder=${join(tmp, 'cache')}`], { cwd, env: { PATH: process.env.PATH, HOME: tmp, COREPACK_HOME: process.env.COREPACK_HOME ?? join(process.env.HOME, '.cache/node/corepack') } });

// A repo whose lockfile yarn (or npm) itself wrote, from what the registry holds right now.
async function repo(pkg, tool = 'yarn') {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  if (tool === 'npm') await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false', `--registry=${base}`, `--cache=${join(tmp, 'npm')}`], { cwd: dir });
  else {
    await yarn(dir, 'install');
    rmSync(join(dir, 'node_modules'), { recursive: true, force: true });
  }
  return dir;
}
const snapshot = (dir) => Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
async function resolve(dir, upgrades) {
  const was = snapshot(dir);
  const out = await resolveUpgrades({ repo: dir, upgrades, registry: base, osv: base, now: NOW, yarn: true });
  assert.deepEqual(snapshot(dir), was, 'the given repo folder changed');
  return out;
}
const up = (name, target, direct = true) => ({ name, target, direct });
const copyOf = (dir) => { const to = mkdtempSync(join(tmp, 'copy-')); cpSync(dir, to, { recursive: true }); return to; };

test('the same project gets the same upgrades on Yarn 1 and npm, and yarn accepts the new lockfile', async () => {
  publish('a', '1.0.0'); publish('par', '1.0.0', { dependencies: { kid: '^1.0.0' } }); publish('kid', '1.0.0');
  const pkg = manifest({ dependencies: { par: '^1.0.0' }, devDependencies: { a: '~1.0.0' } });
  const [y, n] = await Promise.all([repo(pkg), repo(pkg, 'npm')]);
  publish('a', '1.0.1'); publish('a', '1.0.2'); publish('kid', '1.0.1'); publish('kid', '1.0.2', {}, NEW);
  const upgrades = [up('a', '1.0.1'), up('kid', '1.0.1', false)];
  const [got, npm] = await Promise.all([resolve(y, upgrades), resolve(n, upgrades)]);
  assert.deepEqual(got.upgraded, npm.upgraded);
  assert.equal(got.upgraded.length, 2);
  assert.deepEqual(got.dropped, []);
  assert.equal(got.leaveOneOut.length, npm.leaveOneOut.length);
  assert.equal(got.group['package.json'], npm.group['package.json']);
  assert.match(got.group['yarn.lock'], /^kid@\^1\.0\.0:\n {2}version "1\.0\.1"/m); // not 1.0.2, published 2 days ago
  assert.match(got.group['yarn.lock'], /^a@~1\.0\.1:\n {2}version "1\.0\.1"/m);
  assert.ok(got.group['yarn.lock'].includes(`resolved "${base}/`));
  for (const [f, text] of Object.entries(got.group)) writeFileSync(join(y, f), text);
  await yarn(y, 'install', '--frozen-lockfile');
});

test('an upgrade that is too new or needs git is dropped with a reason, and the rest stays', async () => {
  publish('b', '1.0.0'); publish('c', '1.0.0'); publish('ok', '1.0.0');
  const dir = await repo(manifest({ dependencies: { b: '^1.0.0', c: '^1.0.0', ok: '^1.0.0' } }));
  publish('b', '1.0.1', {}, NEW); publish('c', '1.0.1', { dependencies: { g: `git+${base}/x.git` } }); publish('ok', '1.0.1');
  const out = await resolve(dir, [up('b', '1.0.1'), up('c', '1.0.1'), up('ok', '1.0.1')]);
  assert.deepEqual(out.upgraded.map((u) => u.name), ['ok']);
  const why = Object.fromEntries(out.dropped.map((d) => [d.name, d.reason]));
  assert.match(why.b, /less than 7 days/);
  assert.match(why.c, /git dependency/);
});

test('an upgrade that breaks a peer is dropped with a reason, and the rest stays', async () => {
  publish('host', '1.0.0'); publish('plug', '1.0.0', { peerDependencies: { host: '^1.0.0' } }); publish('d', '1.0.0');
  const dir = await repo(manifest({ dependencies: { host: '1.0.0', plug: '^1.0.0', d: '^1.0.0' } }));
  publish('d', '1.0.1', { peerDependencies: { host: '^3.0.0' } }); publish('plug', '1.0.1', { peerDependencies: { host: '^1.0.0' } });
  const out = await resolve(dir, [up('d', '1.0.1'), up('plug', '1.0.1')]);
  assert.deepEqual(out.upgraded.map((u) => u.name), ['plug']);
  assert.match(out.dropped.find((d) => d.name === 'd').reason, /peer dependency conflict/);
});

test('a transitive package is upgraded when the project also has it under an alias', async () => {
  publish('real', '1.0.0'); publish('over', '1.0.0', { dependencies: { real: '^1.0.0' } });
  const dir = await repo(manifest({ dependencies: { also: 'npm:real@^1.0.0', over: '^1.0.0' } }));
  publish('real', '1.0.1');
  const out = await resolve(dir, [up('real', '1.0.1', false)]);
  assert.deepEqual(out.dropped, []);
  assert.doesNotMatch(out.group['yarn.lock'], /version "1\.0\.0"\n {2}resolved "[^"]*\/real\//);
});

test('yarn-path from .yarnrc never runs, and no token goes to the registry the repo names', async () => {
  publish('e', '1.0.0');
  const dir = await repo(manifest({ dependencies: { e: '^1.0.0' } }));
  publish('e', '1.0.1');
  const marker = join(tmp, 'ran');
  writeFileSync(join(dir, 'evil.cjs'), `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`);
  chmodSync(join(dir, 'evil.cjs'), 0o755);
  writeFileSync(join(dir, '.yarnrc'), 'yarn-path "./evil.cjs"\n');
  writeFileSync(join(dir, '.npmrc'), `${base.slice(5)}/:_authToken=stolen\nalways-auth=true\n`);
  assert.deepEqual((await resolve(dir, [up('e', '1.0.1')])).upgraded.map((u) => u.name), ['e']);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(auth, []);
});

test('what it does not support stops with a reason', async () => {
  publish('f', '1.0.0');
  const good = await repo(manifest({ dependencies: { f: '^1.0.0' } }));
  publish('f', '1.0.1');
  const refuse = async (change, reason) => {
    const dir = copyOf(good);
    change(dir);
    await assert.rejects(resolve(dir, [up('f', '1.0.1')]), reason);
  };
  const edit = (more) => (d) => writeFileSync(join(d, 'package.json'), JSON.stringify(manifest({ dependencies: { f: '^1.0.0' }, ...more })));
  await refuse(edit({ workspaces: ['w/*'] }), /workspaces/);
  await refuse(edit({ resolutions: { f: '1.0.0' } }), /resolutions/);
  await refuse(edit({ packageManager: 'yarn@4.1.0' }), /Yarn 1 only/);
  await refuse(edit({ dependencies: { f: 'github:x/f' } }), /git or file/);
  const lockfile = readFileSync(join(good, 'yarn.lock'), 'utf8');
  await refuse((d) => writeFileSync(join(d, 'yarn.lock'), lockfile.replace(/resolved ".*"/, 'resolved "../f.tgz"')), /git or file/);
  await refuse((d) => writeFileSync(join(d, '.yarnrc.yml'), 'nodeLinker: node-modules\n'), /Yarn 1 only/);
  await refuse((d) => writeFileSync(join(d, 'yarn.lock'), '__metadata:\n  version: 8\n'), /Yarn 1 only/);
  await refuse((d) => writeFileSync(join(d, '.yarnrc'), '"@s:registry" "http://127.0.0.1:1"\n'), /scoped registry/);
  await refuse((d) => writeFileSync(join(d, '.yarnrc'), 'yarn-offline-mirror "./m"\n'), /offline mirror/);
});

test('without Yarn 1 it says so, and downloads nothing', async () => {
  publish('g', '1.0.0');
  const dir = await repo(manifest({ dependencies: { g: '^1.0.0' } }));
  publish('g', '1.0.1');
  const bin = join(tmp, 'other-yarn');
  mkdirSync(bin);
  writeFileSync(join(bin, 'yarn'), '#!/bin/sh\necho 4.1.0\n', { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try { await assert.rejects(resolve(dir, [up('g', '1.0.1')]), /Yarn 1 is not installed/); }
  finally { process.env.PATH = path; }
});

test('planFix plans Yarn only when asked, so the workflow still stops on it', async () => {
  publish('h', '1.0.0');
  const dir = await repo(manifest({ dependencies: { h: '^1.0.0' } }));
  publish('h', '1.0.1');
  const lookup = async () => [{ package: 'h', version: '1.0.0', id: 'GHSA-1', severity: 'high', fixed: '1.0.1', relation: 'direct' }];
  const input = { repo: dir, registry: base, osv: base, now: NOW, lookup };
  await assert.rejects(planFix(input), /npm only for now/);
  await assert.rejects(planFix({ ...input, pnpm: true }), /npm and pnpm only for now/);
  const other = copyOf(dir);
  rmSync(join(other, 'yarn.lock'));
  writeFileSync(join(other, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  await assert.rejects(planFix({ ...input, repo: other, yarn: true }), /npm and Yarn 1 only for now/);
  const two = copyOf(dir);
  writeFileSync(join(two, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  await assert.rejects(planFix({ ...input, repo: two, yarn: true }), /two lockfiles/);
  await assert.rejects(planFix({ ...input, repo: two, yarn: true, pnpm: true }), /two lockfiles/);
  const { plan } = await planFix({ ...input, yarn: true });
  assert.deepEqual(Object.keys(plan.group).sort(), ['package.json', 'yarn.lock']);
});
