// A direct dependency written as ^7, ~7.3, 7.x, *, latest or a compound range: the lockfile moves and
// package.json stays. The real npm CLI against a fake registry on 127.0.0.1. No internet.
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

const tmp = mkdtempSync(join(tmpdir(), 'version-ranges-test-'));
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

const run = async (dir, upgrades) => (await import('../src/fix/resolve.mjs')).resolveUpgrades(
  { repo: dir, upgrades, registry: base, osv: base, cache: mkdtempSync(join(tmp, 'cache-')), now: NOW });
const direct = (name, target) => ({ name, target, direct: true });

// npm ci refuses a lockfile that does not match package.json before it fetches anything.
const installable = (dir, files) => {
  write(dir, files);
  return promisify(execFile)('npm', ['ci', '--dry-run', '--ignore-scripts', '--audit=false', `--registry=${base}`,
    `--cache=${mkdtempSync(join(tmp, 'cache-'))}`], { cwd: dir });
};

// Locked at 7.3.7; 7.3.8, 7.4.0 and a new major come out afterwards.
async function locked(name, manifest) {
  publish(name, '7.3.7');
  const dir = await repo(manifest);
  for (const v of ['7.3.8', '7.4.0', '8.0.0']) publish(name, v);
  return dir;
}

for (const [i, spec] of ['^7', '~7.3', '7.x', '7', '*', 'latest', '>=7.3.7 <8', '^7.3', '7.3.7 || ^7.3.8'].entries()) {
  test(`"${spec}" already allows the target: only the lockfile changes`, { timeout: 180_000 }, async () => {
    const name = `fits-${i}`;
    const manifest = { name: 'app', version: '1.0.0', dependencies: { [name]: spec } };
    const dir = await locked(name, { 'package.json': manifest });

    const out = await run(dir, [direct(name, '7.3.8')]);
    assert.deepEqual(out.dropped, []);
    assert.deepEqual(Object.keys(out.group), ['package-lock.json']);
    const { packages } = JSON.parse(out.group['package-lock.json']);
    assert.equal(packages[`node_modules/${name}`].version, '7.3.8');
    assert.deepEqual(packages[''].dependencies, { [name]: spec });
    await installable(dir, out.group);
  });
}

test('a range that does not allow the target keeps the refusal, and no new range is made up', async () => {
  const dir = await locked('narrow', { 'package.json': { name: 'app', version: '1.0.0', dependencies: { narrow: '7.3.x' } } });
  const out = await run(dir, [direct('narrow', '7.4.0')]);
  assert.deepEqual(out.dropped.map((d) => d.reason), ['cannot keep the version range style "7.3.x"']);
  assert.deepEqual(out.group, {});
});

for (const [i, spec] of ['=7.3.7', '= 7.3.7'].entries()) {
  test(`"${spec}" is an exact version: it is upgraded and keeps its =`, { timeout: 180_000 }, async () => {
    const name = `equals-${i}`;
    const dir = await locked(name, { 'package.json': { name: 'app', version: '1.0.0', dependencies: { [name]: spec } } });
    const out = await run(dir, [direct(name, '7.3.8')]);
    assert.deepEqual(out.dropped, []);
    assert.equal(JSON.parse(out.group['package.json']).dependencies[name], '=7.3.8');
    const { packages } = JSON.parse(out.group['package-lock.json']);
    assert.equal(packages[`node_modules/${name}`].version, '7.3.8');
    assert.equal(packages[''].dependencies[name], '=7.3.8');
    await installable(dir, out.group);
  });
}

test('"=7.3.7" in two sections: both keep their =', { timeout: 180_000 }, async () => {
  const dir = await locked('equals-twice', { 'package.json': { name: 'app', version: '1.0.0',
    devDependencies: { 'equals-twice': '=7.3.7' }, peerDependencies: { 'equals-twice': '^7.3.7' } } });
  const out = await run(dir, [direct('equals-twice', '7.3.8')]);
  assert.deepEqual(out.dropped, []);
  const manifest = JSON.parse(out.group['package.json']);
  assert.deepEqual([manifest.devDependencies, manifest.peerDependencies], [{ 'equals-twice': '=7.3.8' }, { 'equals-twice': '^7.3.7' }]);
  await installable(dir, out.group);
});

test('workspaces: a full version is rewritten and a short range next to it is left alone', async () => {
  publish('both', '7.3.7');
  const dir = await repo({
    'package.json': { name: 'mono', version: '1.0.0', workspaces: ['packages/*'] },
    'packages/a/package.json': { name: 'a', version: '1.0.0', devDependencies: { both: '^7' } },
    'packages/b/package.json': { name: 'b', version: '1.0.0', dependencies: { both: '^7.3.7' } },
  });
  publish('both', '7.3.8');
  publish('both', '7.4.0');
  const out = await run(dir, [direct('both', '7.3.8')]);
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(Object.keys(out.group).sort(), ['package-lock.json', 'packages/b/package.json']);
  assert.equal(JSON.parse(out.group['packages/b/package.json']).dependencies.both, '^7.3.8');
  assert.equal(JSON.parse(out.group['package-lock.json']).packages['node_modules/both'].version, '7.3.8');
  await installable(dir, out.group);
});

test('an alias is named as not supported yet', async () => {
  const dir = await locked('real', { 'package.json': { name: 'app', version: '1.0.0', dependencies: { sv: 'npm:real@^7.3.7' } } });
  const out = await run(dir, [direct('real', '7.3.8')]);
  assert.deepEqual(out.dropped.map((d) => d.reason), ['aliases are not supported yet']);
  assert.deepEqual(out.group, {});
});
