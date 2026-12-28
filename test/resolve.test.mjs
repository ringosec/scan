// Resolving upgrades with the real npm CLI against a fake registry and OSV on 127.0.0.1. No internet.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const load = async () => (await import('../src/fix/resolve.mjs')).resolveUpgrades;
const NOW = new Date('2026-06-01T00:00:00Z');
const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-05-30T00:00:00.000Z'; // 2 days before NOW

const tmp = mkdtempSync(join(tmpdir(), 'resolve-test-'));
let server, base;
const registry = new Map(); // name -> { version: { time, ...manifest } }
const advisories = new Map(); // "name@version" -> id
const fixes = new Map(); // id -> { name, fixed }
const requests = [];

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(req.url);
    const send = (json, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    if (req.url === '/v1/querybatch') {
      return send({ results: JSON.parse(body).queries.map((q) => {
        const id = advisories.get(`${q.package.name}@${q.version}`);
        return id ? { vulns: [{ id }] } : {};
      }) });
    }
    if (req.url.startsWith('/v1/vulns/')) {
      const id = req.url.split('/').pop();
      const fix = fixes.get(id);
      return send({ id, ...(fix && { affected: [{ package: { ecosystem: 'npm', name: fix.name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: fix.fixed }] }] }] }) });
    }
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    const versions = registry.get(name);
    if (!versions) return send({ error: 'Not found' }, 404);
    const all = Object.keys(versions);
    send({
      name,
      'dist-tags': { latest: all.at(-1) },
      versions: Object.fromEntries(all.map((v) => {
        const { time, ...manifest } = versions[v];
        return [v, { name, version: v, ...manifest, dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}` } }];
      })),
      time: Object.fromEntries(all.map((v) => [v, versions[v].time])),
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

const publish = (name, version, manifest = {}, time = OLD) => registry.set(name, { ...registry.get(name), [version]: { time, ...manifest } });
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const write = (dir, files) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof content === 'string' ? content : json(content));
  }
};
const snapshot = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort().map((f) => [f, readFileSync(f, 'utf8')]));

// A repo whose lockfile npm itself wrote, from what the registry holds right now.
async function repo(files) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  write(dir, files);
  const at = Object.keys(files).includes('app/package.json') && !files['package.json'] ? join(dir, 'app') : dir;
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false', '--legacy-peer-deps=false',
    `--registry=${base}`, `--cache=${mkdtempSync(join(tmp, 'cache-'))}`], { cwd: at });
  return dir;
}

async function resolve(dir, upgrades, options = {}) {
  const resolveUpgrades = await load();
  const before = snapshot(dir);
  const out = await resolveUpgrades({ repo: dir, upgrades, registry: base, osv: base, cache: mkdtempSync(join(tmp, 'cache-')), now: NOW, ...options });
  assert.deepEqual(snapshot(dir), before, 'the given repo folder changed');
  assert.equal(existsSync(join(dir, 'node_modules')), false);
  return out;
}

const version = (files, key, lock = 'package-lock.json') => JSON.parse(files[lock]).packages[key]?.version;
const direct = (name, target) => ({ name, target, direct: true });
const transitive = (name, target) => ({ name, target, direct: false });

test('direct: keeps the range style and section; group and leave-one-out sets', { timeout: 180_000 }, async () => {
  for (const name of ['caret', 'tilde', 'exact']) publish(name, '1.0.0');
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { caret: '^1.0.0', tilde: '~1.0.0' }, devDependencies: { exact: '1.0.0' } } });
  for (const name of ['caret', 'tilde', 'exact']) { publish(name, '1.0.1'); publish(name, '1.0.2'); }

  const out = await resolve(dir, [direct('caret', '1.0.1'), direct('tilde', '1.0.1'), direct('exact', '1.0.1')]);
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(out.upgraded.map((u) => u.name), ['caret', 'tilde', 'exact']);
  assert.deepEqual(Object.keys(out.group).sort(), ['package-lock.json', 'package.json']);
  const manifest = JSON.parse(out.group['package.json']);
  assert.deepEqual(manifest.dependencies, { caret: '^1.0.1', tilde: '~1.0.1' });
  assert.deepEqual(manifest.devDependencies, { exact: '1.0.1' });
  for (const name of ['caret', 'tilde', 'exact']) assert.equal(version(out.group, `node_modules/${name}`), '1.0.1');

  assert.deepEqual(out.leaveOneOut.map((s) => [s.without, s.includes]), [
    ['caret', ['tilde', 'exact']], ['tilde', ['caret', 'exact']], ['exact', ['caret', 'tilde']],
    [undefined, ['caret']], [undefined, ['tilde']], [undefined, ['exact']],
  ]);
  const withoutTilde = out.leaveOneOut[1].files;
  assert.equal(version(withoutTilde, 'node_modules/tilde'), '1.0.0');
  assert.equal(version(withoutTilde, 'node_modules/caret'), '1.0.1');
  assert.equal(JSON.parse(withoutTilde['package.json']).dependencies.tilde, '~1.0.0');
});

test('same input, same output', async () => {
  publish('same', '1.0.0');
  const dir = await repo({ 'package.json': { version: '1.0.0', dependencies: { same: '^1.0.0' } } }); // no "name"
  publish('same', '1.0.1');
  const a = await resolve(dir, [direct('same', '1.0.1')]);
  assert.deepEqual(await resolve(dir, [direct('same', '1.0.1')]), a);
  assert.deepEqual(a.leaveOneOut, []);
});

test('transitive: updated within the parent range, listed when the range blocks it', async () => {
  publish('leaf', '1.0.0');
  publish('pinned', '1.0.0');
  publish('parent', '1.0.0', { dependencies: { leaf: '^1.0.0', pinned: '1.0.0' } });
  const manifest = { name: 'app', version: '1.0.0', dependencies: { parent: '^1.0.0' } };
  const dir = await repo({ 'package.json': manifest });
  publish('leaf', '1.0.1');
  publish('pinned', '1.0.1');

  const out = await resolve(dir, [transitive('leaf', '1.0.1'), transitive('pinned', '1.0.1')]);
  assert.deepEqual(Object.keys(out.group), ['package-lock.json']);
  assert.equal(version(out.group, 'node_modules/leaf'), '1.0.1');
  assert.equal(version(out.group, 'node_modules/pinned'), '1.0.0');
  assert.deepEqual(out.dropped.map((d) => d.name), ['pinned']);
  assert.match(out.dropped[0].reason, /range/);
});

test('too new and targets with their own advisory are skipped', async () => {
  for (const name of ['fresh', 'bad', 'good', 'host-of-fresh', 'young']) publish(name, '1.0.0');
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { fresh: '^1.0.0', bad: '^1.0.0', good: '^1.0.0', 'host-of-fresh': '^1.0.0' } } });
  publish('fresh', '1.0.1', {}, NEW);
  publish('bad', '1.0.1');
  publish('good', '1.0.1');
  publish('good', '1.0.2', {}, NEW);
  publish('young', '1.0.1', {}, NEW);
  publish('host-of-fresh', '1.0.1', { dependencies: { young: '1.0.1' } });
  advisories.set('bad@1.0.1', 'GHSA-test-0001');

  const out = await resolve(dir, [direct('fresh', '1.0.1'), direct('bad', '1.0.1'), direct('good', '1.0.1'), direct('host-of-fresh', '1.0.1'), direct('good', '9.9.9')]);
  assert.deepEqual(out.upgraded.map((u) => u.name), ['good']);
  const why = Object.fromEntries(out.dropped.map((d) => [`${d.name}@${d.target}`, d.reason]));
  assert.match(why['fresh@1.0.1'], /7 days/);
  assert.match(why['bad@1.0.1'], /GHSA-test-0001/);
  assert.match(why['host-of-fresh@1.0.1'], /7 days/);
  assert.match(why['good@9.9.9'], /not published/);
});

test('transitive: a copy on another major, with its own dependencies, stays where it was', { timeout: 180_000 }, async () => {
  publish('om-leaf', '1.0.0');
  publish('om', '1.0.0');
  publish('om', '2.0.0', { dependencies: { 'om-leaf': '^1.0.0' } });
  publish('om-parent', '1.0.0', { dependencies: { om: '^1.0.0' } });
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { om: '^2.0.0', 'om-parent': '^1.0.0' } } });
  publish('om-leaf', '1.5.0');
  publish('om-new', '1.0.0');
  publish('om', '1.0.1');
  publish('om', '2.5.0', { dependencies: { 'om-new': '^1.0.0' } });
  const deep = 'node_modules/om-parent/node_modules/om';
  const was = readFileSync(join(dir, 'package-lock.json'), 'utf8');
  assert.equal(version({ 'package-lock.json': was }, deep), '1.0.0');

  const out = await resolve(dir, [transitive('om', '1.0.1')]);
  assert.deepEqual(out.dropped, []);
  // Only the old copy differs from the project's own lockfile.
  const [before, now] = [was, out.group['package-lock.json']].map((l) => JSON.parse(l).packages);
  assert.equal(now[deep].version, '1.0.1');
  delete before[deep];
  delete now[deep];
  assert.deepEqual(now, before);
});

test('transitive: another major is not moved onto a closed version, also when a parent pins an old copy', { timeout: 180_000 }, async () => {
  for (const v of ['1.0.0', '2.0.0']) publish('cm', v);
  publish('cm-one', '1.0.0', { dependencies: { cm: '^1.0.0' } });
  publish('cm-pin', '1.0.0', { dependencies: { cm: '1.0.0' } });
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { cm: '^2.0.0', 'cm-one': '^1.0.0', 'cm-pin': '^1.0.0' } } });
  for (const v of ['1.0.1', '2.0.1']) publish('cm', v);

  const out = await resolve(dir, [transitive('cm', '1.0.1')], { skip: new Set(['cm@2.0.1']) });
  assert.deepEqual(out.dropped, []);
  const { packages } = JSON.parse(out.group['package-lock.json']);
  const versions = Object.entries(packages).filter(([key]) => key.endsWith('node_modules/cm')).map(([, e]) => e.version).sort();
  assert.deepEqual(versions, ['1.0.0', '1.0.1', '2.0.0']);
  assert.deepEqual(out.upgraded[0].remaining, ['1.0.0']);
});

test('a target with its own advisory moves to the next fixed version on the same major, unless closed', async () => {
  const names = ['chain', 'jump', 'loop', 'shut'];
  for (const name of names) publish(name, '1.0.0');
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])) } });
  const own = (name, version, fixed) => { advisories.set(`${name}@${version}`, `GHSA-${name}-${version}`); fixes.set(`GHSA-${name}-${version}`, { name, fixed }); };
  for (const name of names) publish(name, '1.0.1');
  publish('chain', '1.0.2');
  publish('chain', '1.0.3');
  own('chain', '1.0.1', '1.0.2');
  own('chain', '1.0.2', '1.0.3');
  publish('jump', '2.0.0');
  own('jump', '1.0.1', '2.0.0');
  for (let i = 1; i < 9; i++) { publish('loop', `1.0.${i}`); own('loop', `1.0.${i}`, `1.0.${i + 1}`); }
  publish('loop', '1.0.9');
  publish('shut', '1.0.2');
  own('shut', '1.0.1', '1.0.2');

  const out = await resolve(dir, names.map((n) => direct(n, '1.0.1')), { skip: new Set(['shut@1.0.2']) });
  assert.deepEqual(out.upgraded.map((u) => [u.name, u.target]), [['chain', '1.0.3']]);
  assert.equal(version(out.group, 'node_modules/chain'), '1.0.3');
  const why = Object.fromEntries(out.dropped.map((d) => [d.name, d.reason]));
  assert.match(why.jump, /own advisory, GHSA-jump-1\.0\.1/);
  assert.match(why.loop, /own advisory, GHSA-loop-/);
  assert.equal(why.shut, 'closed');
});

test('a target with its own advisory is taken only when the plan already lists that one as open', async () => {
  const names = ['listed', 'unlisted', 'cleared'];
  for (const name of names) { publish(name, '1.0.0'); publish(name, '1.0.1'); }
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])) } });
  advisories.set('listed@1.0.1', 'GHSA-open-1');
  advisories.set('unlisted@1.0.1', 'GHSA-new-1');

  const out = await resolve(dir, names.map((n) => ({ ...direct(n, '1.0.1'), open: ['GHSA-open-1'] })));
  assert.deepEqual(out.upgraded.map((u) => [u.name, u.open]), [['listed', ['GHSA-open-1']], ['cleared', []]]);
  assert.deepEqual(out.dropped.map((d) => d.name), ['unlisted']);
  assert.match(out.dropped[0].reason, /own advisory, GHSA-new-1/);
});

test('peer conflict: added one at a time, the conflicting one is dropped', async () => {
  publish('host', '1.0.0');
  publish('plugin', '1.0.0', { peerDependencies: { host: '~1.0.0' } });
  publish('other', '1.0.0');
  const files = { 'package.json': { name: 'app', version: '1.0.0', dependencies: { host: '^1.0.0', plugin: '^1.0.0', other: '^1.0.0' } } };
  const dir = await repo(files);
  publish('host', '1.1.0');
  publish('other', '1.0.1');

  const upgrades = [direct('host', '1.1.0'), direct('other', '1.0.1')];
  const out = await resolve(dir, upgrades);
  assert.deepEqual(out.upgraded.map((u) => u.name), ['other']);
  assert.match(out.dropped[0].reason, /peer|ERESOLVE/);
  assert.equal(version(out.group, 'node_modules/host'), '1.0.0');
  assert.equal(version(out.group, 'node_modules/other'), '1.0.1');

  // The repo's own .npmrc setting is honoured; the rest of that file is not trusted.
  write(dir, { '.npmrc': 'legacy-peer-deps=true\nsave=false\npackage-lock=false\nbefore=2000-01-01\n' });
  const legacy = await resolve(dir, upgrades);
  assert.deepEqual(legacy.dropped, []);
  assert.equal(version(legacy.group, 'node_modules/host'), '1.1.0');
});

// npm 11.6.2 does this to @emnapi/runtime. The npm here is the real one, and then loses `runtime` the same way.
test('an optional package npm drops from the lockfile is put back', { timeout: 180_000 }, async () => {
  publish('runtime', '1.0.0');
  publish('wasm', '1.0.0', { dependencies: { runtime: '^1.0.0' }, cpu: ['wasm32'] });
  publish('image', '1.0.0', { optionalDependencies: { wasm: '1.0.0' } });
  publish('socket', '1.0.0');
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { image: '^1.0.0', socket: '^1.0.0' } } });
  const locked = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages;
  assert.equal(locked['node_modules/runtime'].optional, true);
  publish('socket', '1.0.1');

  const bin = mkdtempSync(join(tmp, 'bin-'));
  const PATH = process.env.PATH;
  writeFileSync(join(bin, 'npm'), `#!/bin/sh
PATH='${PATH}' npm "$@" || exit $?
[ "$1" = install ] || exit 0
exec '${process.execPath}' -e '
const fs = require("fs");
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
delete lock.packages["node_modules/runtime"];
fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\\n");
'
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
  try {
    const out = await resolve(dir, [direct('socket', '1.0.1')]);
    assert.deepEqual(out.dropped, []);
    assert.equal(version(out.group, 'node_modules/socket'), '1.0.1');
    const { packages } = JSON.parse(out.group['package-lock.json']);
    assert.deepEqual(packages['node_modules/runtime'], locked['node_modules/runtime']);
    assert.deepEqual(Object.keys(packages), Object.keys(locked));
  } finally {
    process.env.PATH = PATH;
  }
});

test('workspaces: one root lockfile, the declaring manifest is changed', async () => {
  publish('ws-dep', '1.0.0');
  publish('ws-leaf', '1.0.0');
  publish('ws-parent', '1.0.0', { dependencies: { 'ws-leaf': '^1.0.0' } });
  const dir = await repo({
    'package.json': { name: 'mono', version: '1.0.0', workspaces: ['packages/*'] },
    'packages/a/package.json': { name: 'a', version: '1.0.0', dependencies: { 'ws-dep': '~1.0.0' } },
    'packages/b/package.json': { name: 'b', version: '1.0.0', dependencies: { 'ws-dep': '1.0.0', 'ws-parent': '^1.0.0' } },
  });
  publish('ws-dep', '1.0.1');
  publish('ws-leaf', '1.0.1');

  const upgrades = [direct('ws-dep', '1.0.1'), transitive('ws-leaf', '1.0.1')];
  const out = await resolve(dir, upgrades, { path: 'packages/a' });
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(Object.keys(out.group).sort(), ['package-lock.json', 'packages/a/package.json', 'packages/b/package.json']);
  assert.equal(JSON.parse(out.group['packages/a/package.json']).dependencies['ws-dep'], '~1.0.1');
  assert.equal(JSON.parse(out.group['packages/b/package.json']).dependencies['ws-dep'], '1.0.1');
  assert.equal(version(out.group, 'node_modules/ws-dep'), '1.0.1');
  assert.equal(version(out.group, 'node_modules/ws-leaf'), '1.0.1');
});

test('workspaces on different majors: only the ones on the target major are changed', async () => {
  publish('split', '3.0.4');
  publish('split', '9.0.3');
  const dir = await repo({
    'package.json': { name: 'mono', version: '1.0.0', workspaces: ['packages/*'] },
    'packages/a/package.json': { name: 'a', version: '1.0.0', dependencies: { split: '^3.0.4' } },
    'packages/b/package.json': { name: 'b', version: '1.0.0', dependencies: { split: '^9.0.3' } },
  });
  const installed = (files) => Object.entries(JSON.parse(files['package-lock.json']).packages)
    .filter(([key]) => key.endsWith('node_modules/split')).map(([, e]) => e.version).sort();
  publish('split', '3.0.5');
  publish('split', '9.0.4');
  for (const [target, left] of [['3.0.5', '9.0.3'], ['9.0.4', '3.0.4']]) {
    const out = await resolve(dir, [direct('split', target)]);
    assert.deepEqual(out.dropped, []);
    assert.deepEqual(installed(out.group), [target, left].sort());
    assert.equal(Object.keys(out.group).filter((f) => f.startsWith('packages/')).length, 1);
  }
});

test('a separate lockfile at path: file names are relative to the repo', async () => {
  publish('sub', '1.0.0');
  const dir = await repo({ 'app/package.json': { name: 'app', version: '1.0.0', dependencies: { sub: '^1.0.0' } } });
  publish('sub', '1.0.1');
  const out = await resolve(dir, [direct('sub', '1.0.1')], { path: 'app' });
  assert.deepEqual(Object.keys(out.group).sort(), ['app/package-lock.json', 'app/package.json']);
  await assert.rejects(resolve(dir, [], { path: '..' }), /outside/);
  await assert.rejects(resolve(dir, []), /lockfile/);
});

test('a repo with a shrinkwrap is refused, also beside a package-lock.json and at a workspace root', async () => {
  publish('wrapped', '1.0.0');
  const dir = await repo({ 'package.json': { name: 'root', version: '1.0.0', workspaces: ['pkg'], dependencies: { wrapped: '^1.0.0' } },
    'pkg/package.json': { name: 'pkg', version: '1.0.0' } });
  write(dir, { 'npm-shrinkwrap.json': readFileSync(join(dir, 'package-lock.json'), 'utf8') });
  for (const path of ['.', 'pkg']) await assert.rejects(resolve(dir, [], { path }), /npm-shrinkwrap\.json is not supported/);
});

test('git dependencies are refused, in the repo and behind an upgrade', async () => {
  publish('wraps-git', '1.0.0');
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { 'wraps-git': '^1.0.0' } } });
  publish('wraps-git', '1.0.1', { dependencies: { evil: `git+${base}/evil.git` } });

  const out = await resolve(dir, [direct('wraps-git', '1.0.1')]);
  assert.match(out.dropped[0].reason, /git/);
  assert.deepEqual(out.group, {});
  assert.equal(requests.filter((u) => u.includes('evil')).length, 0);

  for (const spec of [`git+${base}/evil.git`, 'someone/repo', 'file:../x']) {
    write(dir, { 'package.json': { name: 'app', version: '1.0.0', dependencies: { x: spec } } });
    const seen = requests.length;
    await assert.rejects(resolve(dir, [direct('x', '1.0.0')]), /git or file dependency/);
    assert.equal(requests.length, seen, 'nothing was fetched');
  }
});

test('hostile names and versions never reach npm', async () => {
  publish('calm', '1.0.0');
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { calm: '^1.0.0' } } });
  const seen = requests.length;
  const out = await resolve(dir, [direct('--registry=http://evil', '1.0.0'), direct('calm', '1.0.1 --force'), direct('a;rm -rf /', '1.0.0'), transitive('calm', 'latest')]);
  assert.equal(out.dropped.length, 4);
  assert.deepEqual(out.group, {});
  assert.equal(requests.length, seen);
});

test('a longer min-release-age is read the way npm reads it, and one npm cannot read stops the plan', async () => {
  publish('aged', '1.0.0');
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { aged: '^1.0.0' } } });
  publish('aged', '1.0.1'); // 151 days before NOW
  const run = (lines) => {
    writeFileSync(join(dir, '.npmrc'), `${lines}\n`);
    return resolve(dir, [direct('aged', '1.0.1')]);
  };
  for (const line of ['200', '"200"', "'200'", ' 200 ; ours', '200 # ours', '2e2', '3\nmin-release-age="200"']) {
    const out = await run(`min-release-age=${line}`);
    assert.deepEqual(out.upgraded, [], line);
    assert.equal(out.dropped.length, 1, line);
    assert.equal(out.blocked, undefined, line);
  }
  for (const line of ['3', '"3"', '-200', '']) {
    const out = await run(`min-release-age=${line}`);
    assert.equal(version(out.group, 'node_modules/aged'), '1.0.1', line);
  }
  for (const line of ['200d', '"200" ; ours', '${AGE}', 'Infinity', '1e300']) {
    const out = await run(`min-release-age=${line}`);
    assert.match(out.blocked ?? '', /min-release-age/, line);
    assert.ok(!out.blocked.includes(line), 'the value is never printed');
  }
});
