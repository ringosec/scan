// Our weekly plan next to `npm audit fix`, against a registry, npm audit and OSV on 127.0.0.1.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const script = fileURLToPath(new URL('../scripts/compare-fix.mjs', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'compare-fix-test-'));
const old = '2024-01-01T00:00:00.000Z';
let base, server;

// Every package has 1.0.0, with an advisory, and the fixed 1.0.1. `fresh`: 1.0.1 came out an hour ago.
// `worse`: npm audit knows an advisory in 1.0.1 that OSV does not.
// `step`: a second advisory is fixed only in 1.0.2, which has one of its own that npm audit does not know.
before(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = raw.length ? JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw) : {};
    const send = (value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/-/npm/v1/security/advisories/bulk') {
      const found = Object.entries(body).map(([name, versions]) => {
        const advisory = (id, range) => ({ id: `${id}-${name}`, url: `https://github.com/advisories/GHSA-${id}-${name}`, title: id, severity: 'high', vulnerable_versions: range });
        return [name, [...(versions.includes('1.0.0') ? [advisory('old', '<1.0.1')] : []), ...(name === 'worse' && versions.includes('1.0.1') ? [advisory('new', '=1.0.1')] : []),
          ...(name === 'step' && versions.some((v) => v !== '1.0.2') ? [advisory('late', '<1.0.2')] : [])]];
      });
      return send(Object.fromEntries(found.filter(([, list]) => list.length)));
    }
    if (req.url === '/v1/querybatch') {
      return send({ results: body.queries.map(({ version, package: { name } }) => {
        const ids = [version === '1.0.0' && 'old', name === 'step' && (version === '1.0.2' ? 'own' : 'late')].filter(Boolean);
        return ids.length ? { vulns: ids.map((id) => ({ id: `GHSA-${id}-${name}` })) } : {};
      }) });
    }
    const [, id = 'old', name] = /(?:GHSA-(\w+)-)?([^/]+)$/.exec(req.url);
    if (req.url.startsWith('/v1/vulns/')) {
      const events = { old: [{ introduced: '0' }, { fixed: '1.0.1' }], late: [{ introduced: '0' }, { fixed: '1.0.2' }], own: [{ introduced: '1.0.2' }] }[id];
      return send({ id: `GHSA-${id}-${name}`, affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events }] }] });
    }
    const time = { '1.0.0': old, '1.0.1': name === 'fresh' ? new Date(Date.now() - 3_600_000).toISOString() : '2025-01-01T00:00:00.000Z', ...(name === 'step' && { '1.0.2': '2025-02-01T00:00:00.000Z' }) };
    send({ name, 'dist-tags': { latest: Object.keys(time).at(-1) }, time,
      versions: Object.fromEntries(Object.keys(time).map((v) => [v, { name, version: v, dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(name + v).digest('base64')}` } }])) });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); rmSync(tmp, { recursive: true, force: true }); });

function compare(names, { range = '^1.0.0', env = {}, only = [] } = {}) {
  const list = join(mkdtempSync(join(tmp, 'list-')), 'list.json');
  writeFileSync(list, JSON.stringify(Object.fromEntries(names.map((n) => [n, { dependencies: { [n]: range }, before: '2024-02-01' }]))));
  const scratch = mkdtempSync(join(tmp, 'scratch-'));
  return new Promise((ok) => {
    execFile(process.execPath, [script, list, ...only], {
      timeout: 240_000,
      env: { ...process.env, TMPDIR: scratch, npm_config_registry: base, npm_config_cache: join(scratch, 'npm'), RINGOSEC_OSV_URL: base, ...env },
    }, (error, stdout, stderr) => ok({ code: error ? error.code : 0, stdout, stderr, left: readdirSync(scratch).filter((f) => f.startsWith('compare-fix-')) }));
  });
}

test('both clear the same: equal numbers, exit 0, nothing left behind', async () => {
  const { code, stdout, stderr, left } = await compare(['alpha', 'beta']);
  assert.equal(code, 0, stdout + stderr);
  assert.match(stdout, /^alpha: 1 before, npm audit fix clears 1, our plan clears 1$/m);
  assert.match(stdout, /^2 projects, 2 before: npm audit fix clears 2 and adds 0, our plan clears 2 and adds 0$/m);
  assert.doesNotMatch(stdout, /at most \d+ packages/);
  assert.match(stdout, /Our plan: versions at least 7 days.*no major.*Tests are not part/s);
  assert.deepEqual(left, []);
});

test('npm clears more: a fix too new for us, with our reason', async () => {
  const { code, stdout } = await compare(['fresh']);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^fresh: 1 before, npm audit fix clears 1, our plan clears 0$/m);
  assert.match(stdout, /^Cleared only by npm audit fix, by our reason:\n +1 {2}\S/m);
});

test('an upgrade that stops before a version with its own advisory says so', async () => {
  const { code, stdout } = await compare(['step']);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^step: 2 before, npm audit fix clears 2, our plan clears 1$/m);
  assert.match(stdout, /^ +1 {2}upgraded, but the version that fixes it has its own advisory$/m);
});

test('ours clears more: an exact version npm does not change without --force', async () => {
  const { code, stdout } = await compare(['alpha'], { range: '1.0.0' });
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^alpha: 1 before, npm audit fix clears 0, our plan clears 1$/m);
});

test('an upgrade that brings a new advisory is counted apart', async () => {
  const { code, stdout } = await compare(['worse']);
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^worse: 1 before, npm audit fix clears 1 and adds 1, our plan clears 1 and adds 1$/m);
});

test('only the named projects run; an unknown name is no pass', async () => {
  const { code, stdout } = await compare(['alpha', 'beta'], { only: ['beta'] });
  assert.equal(code, 0, stdout);
  assert.match(stdout, /^1 projects, 1 before/m);
  assert.equal((await compare(['alpha'], { only: ['typo'] })).code, 2);
});

test('npm or OSV cannot be reached: exit 2, and the project is not in the totals', async () => {
  const closed = 'http://127.0.0.1:1';
  for (const env of [{ RINGOSEC_OSV_URL: closed }, { npm_config_registry: closed, npm_config_fetch_retries: '0' }]) {
    const { code, stdout } = await compare(['alpha'], { env });
    assert.equal(code, 2, stdout);
    assert.match(stdout, /^NOT CHECKED alpha: /m);
    assert.match(stdout, /^0 projects, 0 before/m);
  }
});
