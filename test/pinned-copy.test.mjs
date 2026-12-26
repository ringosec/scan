// One copy a parent pins, or one installed under another name, must not cost the fix for the other copies.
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
import { planFix } from '../src/fix/plan.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'pinned-copy-test-'));
const registry = {
  dep: { '1.0.0': {}, '1.0.1': {}, '2.0.0': {} },
  loose: { '1.0.0': { dependencies: { dep: '^1.0.0' } } },
  pinned: { '1.0.0': { dependencies: { dep: '1.0.0' } } },
  'via-alias': { '1.0.0': { dependencies: { 'dep-cjs': 'npm:dep@^1.0.0' } } },
};
let server, base, fixOut = true; // whether 1.0.1 is published yet

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    if (!registry[name]) return send({ error: 'Not found' }, 404);
    const all = Object.fromEntries(Object.entries(registry[name]).filter(([v]) => fixOut || v !== '1.0.1'));
    send({
      name,
      'dist-tags': { latest: Object.keys(all).at(-1) },
      versions: Object.fromEntries(Object.entries(all).map(([v, extra]) => [v, { name, version: v, ...extra, dist: {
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

const slow = { timeout: 180_000 };

async function plan(manifest, lockedBeforeFix = true) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  const cache = mkdtempSync(join(tmp, 'cache-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', ...manifest }));
  fixOut = !lockedBeforeFix;
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${base}`, `--cache=${join(tmp, `lock-${fixOut}`)}`], { cwd: repo });
  fixOut = true;
  const lookup = async () => [{
    package: 'dep', version: '1.0.0', id: 'GHSA-aaaa-bbbb-cccc', severity: 'HIGH', fixed: '1.0.1', relation: 'transitive', summary: 'bad',
  }];
  return planFix({ repo, lookup, registry: base, osv: base, cache, now: new Date('2026-06-01T00:00:00Z') });
}
const reasons = (out) => (out.plan ?? out).listed.map((l) => l.reason);
const copies = (out) => Object.entries(JSON.parse(out.plan.group['package-lock.json']).packages)
  .filter(([key, e]) => (e.name ?? key.split('node_modules/').at(-1)) === 'dep').map(([, e]) => e.version).sort();

test('a pinned copy stays and is named; the other copy is upgraded', slow, async () => {
  // The project's own 2.0.0 keeps the two parents from sharing one copy.
  const out = await plan({ dependencies: { dep: '2.0.0', loose: '1.0.0', pinned: '1.0.0' } });
  assert.deepEqual(reasons(out), []);
  assert.deepEqual(out.plan.upgrades.map((u) => [u.name, u.to, u.remaining]), [['dep', '1.0.1', ['1.0.0']]]);
  assert.deepEqual(copies(out), ['1.0.0', '1.0.1', '2.0.0']);
  assert.match(prBody(out.plan, {}).body, /Older copies still installed after this upgrade: `1\.0\.0`/);
});

test('only a pinned copy, alone or shared with another parent: the reason is the parent', slow, async () => {
  for (const dependencies of [{ pinned: '1.0.0' }, { loose: '1.0.0', pinned: '1.0.0' }]) {
    const out = await plan({ dependencies });
    assert.equal(out.plan, undefined);
    assert.deepEqual(reasons(out), ["a parent's version range blocks the fixed version: pinned 1.0.0 (in your package.json) asks for dep 1.0.0"]);
  }
});

test('a pinned copy beside one that is already fixed: nothing moves, so no upgrade is claimed', slow, async () => {
  const out = await plan({ dependencies: { dep: '1.0.1', pinned: '1.0.0' } }, false);
  assert.equal(out.plan, undefined);
  assert.equal(reasons(out).length, 1);
});

test('an override that holds every copy keeps its own reason', slow, async () => {
  const out = await plan({ dependencies: { loose: '1.0.0' }, overrides: { dep: '1.0.0' } });
  assert.match(reasons(out)[0], /^the override "dep": "1\.0\.0"/);
});

test('a copy installed under another name is upgraded too', slow, async () => {
  const out = await plan({ dependencies: { 'via-alias': '1.0.0' } });
  assert.deepEqual(reasons(out), []);
  assert.deepEqual(copies(out), ['1.0.1']);
  assert.deepEqual(out.plan.upgrades[0].remaining, []);
});
