// A fix blocked by the owner's own override names that entry; one blocked by a parent keeps that reason.
// The real npm CLI against a fake registry on 127.0.0.1. No internet.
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

const tmp = mkdtempSync(join(tmpdir(), 'override-reason-test-'));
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
const PARENT = "a parent's version range blocks the fixed version";

// <p>-parent allows any 6.x of <p>-leaf; <p>-leaf 6.3.1 comes out after the lockfile is written.
async function blocked(p, overrides, range = '^6.0.0') {
  publish(`${p}-leaf`, '6.3.0');
  publish(`${p}-parent`, '1.0.0', { dependencies: { [`${p}-leaf`]: range } });
  const dir = await repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { [`${p}-parent`]: '^1.0.0' }, overrides } });
  publish(`${p}-leaf`, '6.3.1');
  const out = await run(dir, [{ name: `${p}-leaf`, target: '6.3.1', direct: false }]);
  assert.deepEqual(out.group, {});
  return out.dropped.map((d) => d.reason);
}
const named = (entry) => [`the override ${entry} in package.json holds it below the fixed version; it would need to allow 6.3.1`];

for (const [what, p, overrides, entry] of [
  ['a top-level entry', 'top', { 'top-leaf': '6.3.0' }, '"top-leaf": "6.3.0"'],
  ['a nested entry', 'nest', { 'nest-parent': { 'nest-leaf': '6.3.0' } }, '"nest-parent" > "nest-leaf": "6.3.0"'],
  ['the "." form', 'dot', { 'dot-leaf': { '.': '6.3.0' } }, '"dot-leaf" > ".": "6.3.0"'],
  ['a key with a version', 'sel', { 'sel-leaf@^6': '6.3.0' }, '"sel-leaf@^6": "6.3.0"'],
]) {
  test(`${what} that holds the package is named`, { timeout: 180_000 }, async () => {
    assert.deepEqual(await blocked(p, overrides), named(entry));
  });
}

test('of two entries only the one that holds the package is named', { timeout: 180_000 }, async () => {
  publish('two-other', '1.0.0');
  assert.deepEqual(await blocked('two', { 'two-parent': { 'two-leaf': '6.3.0' }, 'two-other': { 'two-leaf': '6.3.0' } }),
    named('"two-parent" > "two-leaf": "6.3.0"'));
});

// Removing the entry does not help here, because the parent asks for an old version too. Changing it does.
for (const [what, p, overrides, entry] of [
  ['a top-level entry', 'pintop', { 'pintop-leaf': '6.3.0' }, '"pintop-leaf": "6.3.0"'],
  ['a nested entry', 'pinnest', { 'pinnest-parent': { 'pinnest-leaf': '6.3.0' } }, '"pinnest-parent" > "pinnest-leaf": "6.3.0"'],
  ['one of two entries', 'pintwo', { 'pintwo-parent': { 'pintwo-leaf': '6.3.0' }, 'pintwo-other': { 'pintwo-leaf': '6.3.0' } }, '"pintwo-parent" > "pintwo-leaf": "6.3.0"'],
]) {
  test(`${what} is named when the parent's own range is too old as well`, { timeout: 180_000 }, async () => {
    publish(`${p}-other`, '1.0.0');
    assert.deepEqual(await blocked(p, overrides, '6.2.0'), named(entry));
  });
}

test('the parent is the cause: its reason stays, also next to an override that is not', { timeout: 180_000 }, async () => {
  assert.deepEqual(await blocked('plain', undefined, '6.3.0'), [`${PARENT}: plain-parent 1.0.0 (in your package.json) asks for plain-leaf 6.3.0`]);
  publish('far-other', '1.0.0');
  assert.deepEqual(await blocked('far', { 'far-other': { 'far-leaf': '6.3.0' } }, '6.3.0'),
    [`${PARENT}: far-parent 1.0.0 (in your package.json) asks for far-leaf 6.3.0`]);
});

// A direct dependency that also has an override: npm refuses to change the one line without the other (EOVERRIDE).
// <p>-leaf is on 6.3.0; 6.3.1 (the target) and the newer 6.4.0 come out after the lockfile is written.
async function direct(p, range, overrides, more = {}) {
  publish(`${p}-leaf`, '5.0.0');
  publish(`${p}-leaf`, '6.3.0');
  publish(`${p}-old`, '1.0.0', { dependencies: { [`${p}-leaf`]: '^5.0.0' } });
  const manifest = { name: 'app', version: '1.0.0', dependencies: { [`${p}-leaf`]: range, ...more }, overrides };
  const dir = await repo({ 'package.json': manifest });
  publish(`${p}-leaf`, '5.1.0');
  publish(`${p}-leaf`, '6.3.1');
  publish(`${p}-leaf`, '6.4.0');
  const out = await run(dir, [{ name: `${p}-leaf`, target: '6.3.1', direct: true }]);
  const lock = out.group['package-lock.json'] && JSON.parse(out.group['package-lock.json']).packages;
  return { out, reasons: out.dropped.map((d) => d.reason), manifest, version: (at) => lock?.[at]?.version };
}

for (const [what, p, overrides] of [
  ['the same range', 'same', { 'same-leaf': '^6.0.0' }],
  ['the same range in the "." form', 'samedot', { 'samedot-leaf': { '.': '^6.0.0' } }],
]) {
  test(`an override with ${what} that allows the target: only the lockfile changes, to exactly the target`, { timeout: 180_000 }, async () => {
    const { out, reasons, version } = await direct(p, '^6.0.0', overrides);
    assert.deepEqual(reasons, []);
    assert.deepEqual(Object.keys(out.group), ['package-lock.json']);
    assert.equal(version(`node_modules/${p}-leaf`), '6.3.1');
  });
}

test('an override for one major: the copy on another major stays where it is', { timeout: 180_000 }, async () => {
  const { out, reasons, version } = await direct('two6', '^6.0.0', { 'two6-leaf@^6': '^6.0.0' }, { 'two6-old': '^1.0.0' });
  assert.deepEqual(reasons, []);
  assert.deepEqual(Object.keys(out.group), ['package-lock.json']);
  assert.equal(version('node_modules/two6-leaf'), '6.3.1');
  assert.equal(version('node_modules/two6-old/node_modules/two6-leaf'), '5.0.0');
});

test('an override that does not allow the target: both lines are named, and nothing changes', { timeout: 180_000 }, async () => {
  const { out, reasons } = await direct('exact', '6.3.0', { 'exact-leaf': '6.3.0' });
  assert.deepEqual(out.group, {});
  assert.deepEqual(reasons, ['package.json asks for "6.3.0" and has the override "exact-leaf": "6.3.0"; both lines would need to allow 6.3.1']);
});

test('an override that points at the dependency ("$name") still moves with it', { timeout: 180_000 }, async () => {
  const { out, reasons, manifest, version } = await direct('ref', '^6.0.0', { 'ref-leaf': '$ref-leaf' });
  assert.deepEqual(reasons, []);
  assert.deepEqual(JSON.parse(out.group['package.json']), { ...manifest, dependencies: { 'ref-leaf': '^6.3.1' } });
  assert.equal(version('node_modules/ref-leaf'), '6.3.1');
});
