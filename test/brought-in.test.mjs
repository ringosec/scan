// The packages an upgrade brings in are checked too: one with a new advisory leaves that upgrade out.
// The real npm CLI against a fake registry and OSV on 127.0.0.1. No internet.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveUpgrades } from '../src/fix/resolve.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'brought-in-test-'));
const registry = new Map(); // name -> { version: dependencies }
let bad = {}; // name@version -> advisory id
let asked = [], down = () => false;
let server, base;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') {
      const pairs = JSON.parse(body).queries.map((q) => `${q.package.name}@${q.version}`);
      asked.push(...pairs);
      if (down(pairs)) return send({}, 400);
      return send({ results: pairs.map((p) => (bad[p] ? { vulns: [{ id: bad[p] }] } : {})) });
    }
    if (req.url.startsWith('/v1/vulns/')) {
      const id = req.url.split('/').at(-1);
      const hits = Object.keys(bad).filter((p) => bad[p] === id);
      return send({ id, summary: 'bad', database_specific: { severity: 'HIGH' }, affected: [{
        package: { ecosystem: 'npm', name: hits[0].split('@')[0] }, versions: hits.map((p) => p.split('@')[1]),
        ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '9.0.0' }] }],
      }] });
    }
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    const all = registry.get(name);
    if (!all) return send({ error: 'Not found' }, 404);
    send({
      name,
      'dist-tags': { latest: Object.keys(all).at(-1) },
      versions: Object.fromEntries(Object.entries(all).map(([v, dependencies]) => [v, { name, version: v, dependencies, dist: {
        tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}`,
      } }])),
      time: Object.fromEntries(Object.keys(all).map((v) => [v, '2026-01-01T00:00:00.000Z'])),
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

// `one` 1.0.1 brings in `extra`; `two` 1.0.1 brings in nothing.
beforeEach(() => {
  bad = {}; asked = []; down = () => false;
  registry.clear();
  registry.set('one', { '1.0.0': {}, '1.0.1': { extra: '^2.0.0' } });
  registry.set('two', { '1.0.0': {}, '1.0.1': {} });
  registry.set('extra', { '1.0.0': {}, '2.0.0': {} });
});

const cache = () => mkdtempSync(join(tmp, 'cache-'));

async function run(dependencies = {}) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { one: '1.0.0', two: '1.0.0', ...dependencies } }));
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${base}`, `--cache=${cache()}`], { cwd: repo });
  return resolveUpgrades({
    repo, upgrades: ['one', 'two'].map((name) => ({ name, target: '1.0.1', direct: true })),
    registry: base, osv: base, cache: cache(), now: new Date('2026-06-01T00:00:00Z'),
  });
}
const names = (out) => out.upgraded.map((u) => u.name);

test('an upgrade that brings in a package with an advisory is left out, and the others go ahead', { timeout: 180_000 }, async () => {
  bad = { 'extra@2.0.0': 'GHSA-new' };
  const out = await run();
  assert.deepEqual(names(out), ['two']);
  assert.equal(out.dropped.length, 1);
  assert.equal(out.dropped[0].name, 'one');
  assert.match(out.dropped[0].reason, /extra 2\.0\.0.*GHSA-new/);
  assert.doesNotMatch(out.group['package-lock.json'], /node_modules\/extra/);
});

test('a new package without an advisory changes nothing, and is asked about once', { timeout: 180_000 }, async () => {
  const out = await run();
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(names(out), ['one', 'two']);
  assert.equal(asked.filter((p) => p === 'extra@2.0.0').length, 1);
});

test('an advisory the old lockfile already had does not block', { timeout: 180_000 }, async () => {
  bad = { 'extra@1.0.0': 'GHSA-old', 'extra@2.0.0': 'GHSA-old' };
  const out = await run({ extra: '1.0.0' });
  assert.deepEqual(out.dropped, []);
  assert.deepEqual(names(out), ['one', 'two']);
});

test('no answer from OSV about a new package stops the plan', { timeout: 180_000 }, async () => {
  down = (pairs) => pairs.includes('extra@2.0.0');
  await assert.rejects(run(), /OSV/i);
});
