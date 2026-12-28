// `ringosec fix --alerts <file>`: another scanner's alerts, planned together with OSV's. Real git repos in tmp;
// the registry and OSV are on 127.0.0.1. OSV knows only the advisory on alpha.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fix } from '../src/fix/command.mjs';

const ALPHA = 'GHSA-aaaa-aaaa-aaaa', BETA = 'GHSA-bbbb-bbbb-bbbb', DELTA = 'GHSA-dddd-dddd-dddd', DELTA_NEW = 'GHSA-dddd-dddd-dd22';
const TIMES = { '1.0.0': '2026-01-01T00:00:00.000Z', '1.0.1': '2026-01-01T00:00:00.000Z' };
const tmp = mkdtempSync(join(tmpdir(), 'alerts-command-'));
let base;
let server;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') {
      return send({ results: JSON.parse(body).queries.map((q) => (q.package.name === 'alpha' && q.version === '1.0.0' ? { vulns: [{ id: ALPHA }] } : {})) });
    }
    if (req.url.startsWith('/v1/vulns/')) {
      return send({ id: ALPHA, affected: [{ package: { ecosystem: 'npm', name: 'alpha' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }] });
    }
    const name = req.url.split('/').pop();
    // delta 1.0.2 is one day old, so it is too new to use.
    const time = { ...TIMES, ...(name === 'delta' && { '1.0.2': '2026-05-31T00:00:00.000Z' }) };
    const versions = Object.keys(time);
    send({ name, 'dist-tags': { latest: versions.at(-1) }, time,
      versions: Object.fromEntries(versions.map((v) => [v, { name, version: v, dist: { tarball: `${base}/${name}-${v}.tgz`, integrity: 'sha512-AAAA' } }])) });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); rmSync(tmp, { recursive: true, force: true }); });

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
function app(...names) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  const dependencies = Object.fromEntries(names.map((n) => [n, '^1.0.0']));
  const root = { name: 'app', version: '1.0.0', dependencies };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(root));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ ...root, dependencies: undefined, lockfileVersion: 3,
    packages: { '': root, ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) } }));
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'start');
  return dir;
}
let files = 0;
const save = (text) => { const file = join(tmp, `alerts-${files++}.json`); writeFileSync(file, text); return file; };
const audit = (...alerts) => save(JSON.stringify({ auditReportVersion: 2, vulnerabilities: Object.fromEntries(alerts.map(([name, id, range], i) => [
  `${name}${i}`, { name, via: [{ name, url: `https://github.com/advisories/${id}`, severity: 'high', cwe: [], range }] }])) }));
const run = (dir, alerts) => fix(dir, { registry: base, osv: base, now: new Date('2026-06-01T00:00:00Z'), cache: mkdtempSync(join(tmp, 'cache-')), alerts });
const versionOf = (dir, name) => JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages[`node_modules/${name}`].version;
const times = (text, part) => text.split(part).length - 1;

test('an alert OSV does not have is upgraded, and one both have appears once', { timeout: 180_000 }, async () => {
  const dir = app('alpha', 'beta');
  const { code, out } = await run(dir, audit(['alpha', ALPHA, '<1.0.1'], ['beta', BETA, '<1.0.1']));
  assert.equal(code, 0, out);
  assert.deepEqual(['alpha', 'beta'].map((n) => versionOf(dir, n)), ['1.0.1', '1.0.1']);
  assert.match(out, new RegExp(`beta 1\\.0\\.0 → 1\\.0\\.1 +${BETA}`));
  assert.equal(times(out, ALPHA), 1, out);
  assert.doesNotMatch(out, /not used/);
});

test('an alert the older version does not fix is not named as fixed', { timeout: 180_000 }, async () => {
  const dir = app('delta');
  const { out } = await run(dir, audit(['delta', DELTA, '<1.0.1'], ['delta', DELTA_NEW, '<1.0.2']));
  assert.equal(versionOf(dir, 'delta'), '1.0.1', out);
  assert.match(out, new RegExp(`delta 1\\.0\\.0 → 1\\.0\\.1 +${DELTA} +\\(still open: ${DELTA_NEW}\\)`));
});

test('an alert with no fix is still named as open after the upgrade', { timeout: 180_000 }, async () => {
  for (const [name, range] of [['beta', '<1.0.1'], ['delta', '<1.0.2']]) {
    const dir = app(name);
    const { out } = await run(dir, audit([name, DELTA, '<1.0.1'], [name, DELTA_NEW, range], [name, BETA, '*']));
    assert.equal(versionOf(dir, name), '1.0.1', out);
    assert.match(out, new RegExp(`still open: .*${BETA}`));
  }
});

test('says how many alerts were not used, and is not clean then', { timeout: 180_000 }, async () => {
  const dir = app('beta');
  const { code, out } = await run(dir, audit(['gone', ALPHA, '<1.0.1'], ['other', BETA, '<1.0.1']));
  assert.match(out, /2 alerts in the file were not used/);
  assert.equal(code, 1);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('the command line: a file that cannot be used exits 2 and changes nothing', () => {
  const dir = app('alpha');
  const cli = (...args) => { try { return `0 ${execFileSync('node', [resolve('src/cli.mjs'), ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' })}`; } catch (e) { return `${e.status} ${e.stderr}`; } };
  for (const [file, why] of [
    [save('{"hello":1}'), /not a known alert format/], [save('nope'), /not valid JSON/], [join(tmp, 'missing.json'), /cannot read the alerts file/], ['', /cannot read the alerts file/],
  ]) {
    const out = cli('fix', '--alerts', file);
    assert.match(out, /^2 ringosec: /);
    assert.match(out.split('\n')[0], why);
    assert.equal(git(dir, 'status', '--porcelain'), '');
  }
  for (const args of [['scan'], ['init'], ['new', '--base', 'HEAD']]) assert.match(cli(...args, '--alerts', 'x.json'), /^2 ringosec: --alerts goes with fix/);
  assert.match(cli('--help'), /ringosec fix \[path\] \[--alerts <file>\]/);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});
