// Packages that require each other at one exact version, as Angular's do, are upgraded together.
// The real npm CLI against a fake registry and OSV on 127.0.0.1. No internet.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'peer-family-test-'));
const on = (name, range, extra) => ({ peerDependencies: { [name]: range }, ...extra });
const registry = {
  k: { '1.0.0': {}, '1.0.1': {}, '1.0.2': {} },
  kp: { '1.0.0': on('k', '1.0.0'), '1.0.1': on('k', '1.0.1'), '1.0.2': on('k', '1.0.2') },
  // Needs kp, not k: it moves because kp does.
  kpp: { '1.0.0': on('kp', '1.0.0'), '1.0.1': on('kp', '1.0.1'), '1.0.2': on('kp', '1.0.2') },
  stuck: { '1.0.0': on('k', '1.0.0'), '2.0.0': on('k', '1.0.1') },
  fresh: { '1.0.0': on('k', '1.0.0'), '1.0.1': on('k', '1.0.1', { young: true }) },
};
let server, base;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    if (!registry[name]) return send({ error: 'Not found' }, 404);
    const all = registry[name];
    send({
      name,
      'dist-tags': { latest: Object.keys(all).at(-1) },
      versions: Object.fromEntries(Object.entries(all).map(([v, extra]) => [v, { name, version: v, ...extra, dist: {
        tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}`,
      } }])),
      time: Object.fromEntries(Object.keys(all).map((v) => [v, all[v].young ? '2026-05-31T00:00:00.000Z' : '2026-01-01T00:00:00.000Z'])),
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

const slow = { timeout: 180_000 };
const cache = join(tmp, 'cache');

// `bad`: the packages whose 1.0.0 has an advisory fixed in 1.0.1, in the order they are tried.
async function plan(names, bad, style = '^') {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  const file = join(repo, 'package.json');
  const manifest = (spec) => JSON.stringify({ name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((n) => [n, spec])) });
  const install = () => promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${base}`, `--cache=${cache}`], { cwd: repo });
  writeFileSync(file, manifest('1.0.0'));
  await install();
  writeFileSync(file, manifest(`${style}1.0.0`));
  await install();
  const lookup = async () => bad.map((name, i) => ({
    package: name, version: '1.0.0', id: `GHSA-aaaa-bbbb-ccc${i + 2}`, severity: i ? 'LOW' : 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 'bad',
  }));
  return planFix({ repo, lookup, registry: base, osv: base, cache, now: new Date('2026-06-01T00:00:00Z') });
}
const names = (list) => list.map((p) => p.name);
const versions = (out) => Object.fromEntries(Object.entries(JSON.parse(out.plan.group['package-lock.json']).packages)
  .filter(([key]) => key).map(([key, e]) => [key.replace('node_modules/', ''), e.version]));
const body = (out) => prBody(selectionFor(out.plan, 0), {}).body;
const conflict = 'peer dependency conflict (ERESOLVE)';
const holds = (name) => `${name} 1.0.0 (in your package.json) asks for k 1.0.0`;

test('only one has an advisory: the one that needs its exact version moves along, and the PR says so', slow, async () => {
  const out = await plan(['k', 'kp'], ['k']);
  assert.deepEqual(names(out.plan.upgrades), ['k']);
  assert.deepEqual(out.plan.listed, []);
  assert.deepEqual(versions(out), { k: '1.0.1', kp: '1.0.1' });
  assert.deepEqual(JSON.parse(out.plan.group['package.json']).dependencies, { k: '^1.0.1', kp: '^1.0.1' });
  assert.match(body(out), /Upgraded along with it, because their peer ranges only allow matching versions: `kp` `1\.0\.0` → `1\.0\.1`/);
});

test('the advisory is on the one that needs the other, and a third needs that one', slow, async () => {
  const out = await plan(['k', 'kp', 'kpp'], ['kp'], '');
  assert.deepEqual(versions(out), { k: '1.0.1', kp: '1.0.1', kpp: '1.0.1' });
  assert.deepEqual(JSON.parse(out.plan.group['package.json']).dependencies, { k: '1.0.1', kp: '1.0.1', kpp: '1.0.1' });
  assert.deepEqual(names(out.plan.upgrades[0].along).sort(), ['k', 'kpp']);
});

test('both have advisories: both count as upgraded, and nothing is listed as left out', slow, async () => {
  const out = await plan(['k', 'kp'], ['k', 'kp']);
  assert.deepEqual(names(out.plan.upgrades).sort(), ['k', 'kp']);
  assert.deepEqual(out.plan.listed, []);
  assert.doesNotMatch(body(out), /Upgraded along|Not in this PR/);
});

test('a range style npm cannot restyle stays as written', slow, async () => {
  const out = await plan(['k', 'kp'], ['k'], '1.x || ^');
  assert.equal(out.plan.group['package.json'], undefined);
  assert.deepEqual(versions(out), { k: '1.0.1', kp: '1.0.1' });
});

test('no matching version on the same major, or one that is too new: the reason stays, and no file changes', slow, async () => {
  for (const other of ['stuck', 'fresh']) {
    const out = await plan(['k', other], ['k']);
    assert.equal(out.plan, undefined, other);
    assert.deepEqual(out.listed.map((l) => l.reason), [`${conflict}: ${holds(other)}`]);
  }
});

test('one of the set cannot move: none of it does', slow, async () => {
  const out = await plan(['k', 'kp', 'stuck'], ['k']);
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.listed.map((l) => l.reason), [`${conflict}: ${holds('stuck')}`]);
});
