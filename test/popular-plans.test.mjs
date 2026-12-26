// The release check on common projects, against a registry and OSV on 127.0.0.1.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/popular-plans.mjs', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'popular-plans-test-'));
let base, server;

// Every package has 1.0.0 (with an advisory) and 1.0.1. Only `stuck` has no fixed version.
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') {
      return send({ results: JSON.parse(body).queries.map((q) => (q.version === '1.0.0' ? { vulns: [{ id: `GHSA-${q.package.name}` }] } : {})) });
    }
    const name = req.url.split('/').pop().replace('GHSA-', '');
    if (req.url.startsWith('/v1/vulns/')) {
      const events = [{ introduced: '0' }, ...(name === 'stuck' ? [] : [{ fixed: '1.0.1' }])];
      return send({ id: `GHSA-${name}`, affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events }] }] });
    }
    const times = { '1.0.0': '2024-01-01T00:00:00.000Z', '1.0.1': '2025-01-01T00:00:00.000Z' };
    send({ name, 'dist-tags': { latest: '1.0.1' }, time: times,
      versions: Object.fromEntries(Object.keys(times).map((v) => [v, { name, version: v, dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(name + v).digest('base64')}` } }])) });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); rmSync(tmp, { recursive: true, force: true }); });

const project = (name, extra) => ({ dependencies: { [name]: '^1.0.0' }, before: '2024-02-01', ...extra });
function check(projects, env = {}) {
  const list = join(mkdtempSync(join(tmp, 'list-')), 'list.json');
  writeFileSync(list, JSON.stringify(projects));
  const scratch = mkdtempSync(join(tmp, 'scratch-'));
  return new Promise((ok) => {
    execFile(process.execPath, [script, list], {
      timeout: 120_000,
      env: { ...process.env, TMPDIR: scratch, npm_config_registry: base, npm_config_cache: join(scratch, 'npm'), RINGOSEC_OSV_URL: base, ...env },
    }, (error, stdout, stderr) => ok({ code: error ? error.code : 0, stdout, stderr, left: readdirSync(scratch).filter((f) => f.startsWith('popular-')) }));
  });
}

test('every project gets a plan: its upgrades are named, exit 0, nothing left behind', async () => {
  const { code, stdout, stderr, left } = await check({ alpha: project('alpha'), beta: project('beta') });
  assert.equal(code, 0, stdout + stderr);
  assert.match(stdout, /^alpha: alpha 1\.0\.0 → 1\.0\.1$/m);
  assert.match(stdout, /^beta: beta 1\.0\.0 → 1\.0\.1$/m);
  assert.deepEqual(left, []);
});

test('a project that must get a plan gets none: the reason, exit 1', async () => {
  const { code, stdout } = await check({ alpha: project('alpha'), stuck: project('stuck') });
  assert.equal(code, 1, stdout);
  assert.match(stdout, /^FAIL stuck: no plan: no advisory has an upgrade/m);
});

test('a project known to get none is shown and does not fail', async () => {
  const { code, stdout } = await check({ alpha: project('alpha'), stuck: project('stuck', { none: 'no fix exists' }) });
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^stuck: no plan: no advisory has an upgrade/m);
});

test('OSV or npm cannot be reached: exit 2, also when another project gets no plan', async () => {
  const list = { stuck: project('stuck'), alpha: project('alpha') };
  const closed = 'http://127.0.0.1:1';
  const osv = await check(list, { RINGOSEC_OSV_URL: closed });
  assert.equal(osv.code, 2, osv.stdout);
  assert.match(osv.stdout, /^NOT CHECKED alpha: /m);
  assert.equal((await check(list, { npm_config_registry: closed, npm_config_fetch_retries: '0' })).code, 2);
});

test('an empty list is no pass', async () => {
  assert.equal((await check({})).code, 2);
});
