// A fix released this week does not hold back an older fix of the same package.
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
import { prBody } from '../src/fix/body.mjs';
import { planFix } from '../src/fix/plan.mjs';
import { compare } from '../src/fix/select.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'too-new-test-'));
const NOW = new Date('2026-04-03T00:00:00Z');
const OLD = '2021-02-20T00:00:00.000Z', WEEK = '2026-04-01T00:00:00.000Z';
let versions, advisories; // version -> publish time; id -> { from?, fixed, severity }
let server, base;

const hits = (v) => Object.keys(advisories).filter((id) => compare(v, advisories[id].from ?? '0.0.0') >= 0 && compare(v, advisories[id].fixed) < 0);

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map((q) => ({ vulns: hits(q.version).map((id) => ({ id })) })) });
    if (req.url.startsWith('/v1/vulns/')) {
      const id = req.url.split('/').at(-1);
      const { from = '0', fixed, severity } = advisories[id];
      return send({ id, summary: 'bad', database_specific: { severity }, affected: [{
        package: { ecosystem: 'npm', name: 'lib' }, ranges: [{ type: 'SEMVER', events: [{ introduced: from }, { fixed }] }],
      }] });
    }
    if (req.url.split('?')[0] !== '/lib') return send({ error: 'Not found' }, 404);
    send({
      name: 'lib',
      'dist-tags': { latest: Object.keys(versions).at(-1) },
      versions: Object.fromEntries(Object.keys(versions).map((v) => [v, { name: 'lib', version: v, dist: {
        tarball: `${base}/lib/-/lib-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(v).digest('base64')}`,
      } }])),
      time: versions,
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

// 4.0.2 fixes everything and is two days old. 4.0.1 fixes the high one and is years old.
beforeEach(() => {
  versions = { '4.0.0': OLD, '4.0.1': OLD, '4.0.2': WEEK, '5.0.0': OLD };
  advisories = { 'GHSA-high': { fixed: '4.0.1', severity: 'HIGH' }, 'GHSA-crit': { fixed: '4.0.2', severity: 'CRITICAL' } };
});

async function plan(options = {}) {
  const repo = mkdtempSync(join(tmp, 'repo-')), cache = mkdtempSync(join(tmp, 'cache-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lib: '4.0.0' } }));
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false', `--registry=${base}`, `--cache=${cache}`], { cwd: repo });
  return planFix({ repo, registry: base, osv: base, cache, now: NOW, ...options });
}
const ids = (list) => list.map((a) => a.id);
const none = async (options) => {
  const out = await plan(options);
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.listed.map((p) => [p.name, p.reason]), [['lib', 'published less than 7 days ago']]);
};
const slow = { timeout: 180_000 };

test('the older fix is taken, and what it leaves open is listed with the reason', slow, async () => {
  const { plan: p } = await plan();
  const [u] = p.upgrades;
  assert.deepEqual([u.to, u.severity, ids(u.advisories), ids(u.open)], ['4.0.1', 'HIGH', ['GHSA-high'], ['GHSA-crit']]);
  assert.match(p.group['package-lock.json'], /lib-4\.0\.1\.tgz/);
  assert.match(prBody(p).body, /Still open after this upgrade: \[GHSA-crit\]\S*, CRITICAL, fixed in `4\.0\.2`, which was published less than 7 days ago\n/);
});

test('the highest version that is old enough is used', slow, async () => {
  versions = { '4.0.0': OLD, '4.0.1': OLD, '4.0.2': OLD, '4.0.3': WEEK, '5.0.0': OLD };
  advisories['GHSA-crit'].fixed = '4.0.3';
  assert.equal((await plan()).plan.upgrades[0].to, '4.0.2');
});

test('an older version with an advisory of its own is passed over', slow, async () => {
  versions = { '4.0.0': OLD, '4.0.1': OLD, '4.0.2': OLD, '4.0.3': WEEK };
  advisories['GHSA-crit'].fixed = '4.0.3';
  advisories['GHSA-mid'] = { fixed: '4.0.2', severity: 'LOW' };
  advisories['GHSA-new'] = { from: '4.0.2', fixed: '4.0.3', severity: 'LOW' };
  const { plan: p } = await plan();
  assert.equal(p.upgrades[0].to, '4.0.1');
  assert.match(prBody(p).body, /\[GHSA-mid\]\S*, LOW, fixed in `4\.0\.2`, which has the advisory \[GHSA-new\]/);
});

test('an advisory that no version of this major fixes keeps its own reason', slow, async () => {
  advisories['GHSA-major'] = { fixed: '5.0.0', severity: 'LOW' };
  const { plan: p } = await plan();
  assert.deepEqual([p.upgrades[0].to, ids(p.upgrades[0].open).sort()], ['4.0.1', ['GHSA-crit', 'GHSA-major']]);
  assert.match(prBody(p).body, /\[GHSA-major\]\S*, LOW, fixed only in `5\.0\.0`/);
});

test('nothing changes when no version that is old enough fixes anything', slow, async () => {
  advisories['GHSA-high'].fixed = '4.0.2';
  await none();
});

test('malware that the older version still has holds it back', slow, async () => {
  advisories['MAL-1'] = { fixed: '4.0.2', severity: 'CRITICAL' };
  await none();
});

test('an older version that was closed before is not offered again', slow, async () => {
  await none({ closed: ['<!-- ringosec lib@4.0.1 -->'] });
});
