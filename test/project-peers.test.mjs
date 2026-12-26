// A project that only installs with --legacy-peer-deps is told so; no upgrade is blamed for it.
// The real npm CLI against a fake registry and OSV on 127.0.0.1. No internet.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'project-peers-test-'));
const log = join(tmp, 'npm.log');
const PATH = process.env.PATH;
// `plugin` needs host 1. `other` and `more` have no peers.
const registry = {
  host: { '1.0.0': {}, '1.1.0': {}, '2.0.0': {} },
  plugin: { '1.0.0': { peerDependencies: { host: '~1.0.0' } } },
  other: { '1.0.0': {}, '1.0.1': {} },
  more: { '1.0.0': {}, '1.0.1': {} },
};
let server, base;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    const all = registry[name];
    if (!all) return send({ error: 'Not found' }, 404);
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
  // An `npm` first on PATH that notes its command and then runs the real one.
  const real = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  const bin = mkdtempSync(join(tmp, 'bin-'));
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$1" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${PATH}`;
});

after(() => {
  process.env.PATH = PATH;
  server?.closeAllConnections();
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => writeFileSync(log, ''));
const ciRuns = () => readFileSync(log, 'utf8').split('\n').filter((l) => l === 'ci').length;

// Plans the given upgrades for a project that npm locked with --legacy-peer-deps.
async function plan(dependencies, targets, npmrc) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  const cache = mkdtempSync(join(tmp, 'cache-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }));
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false', '--legacy-peer-deps',
    `--registry=${base}`, `--cache=${cache}`], { cwd: repo });
  if (npmrc) writeFileSync(join(repo, '.npmrc'), npmrc);
  writeFileSync(log, '');
  const lookup = async () => Object.entries(targets).map(([name, fixed]) => ({
    package: name, version: dependencies[name], id: `GHSA-${name}`, severity: 'HIGH', fixed, relation: 'direct', summary: 'bad',
  }));
  return planFix({ repo, lookup, registry: base, osv: base, cache, now: new Date('2026-06-01T00:00:00Z') });
}
const BROKEN = { host: '2.0.0', plugin: '1.0.0', other: '1.0.0', more: '1.0.0' };

test('a project that needs --legacy-peer-deps gets the .npmrc line, and no upgrade is blamed', { timeout: 180_000 }, async () => {
  const out = await plan(BROKEN, { other: '1.0.1', more: '1.0.1' });
  assert.match(out.nothing, /--legacy-peer-deps/);
  assert.match(out.nothing, /legacy-peer-deps=true.*\.npmrc/);
  assert.deepEqual(out.listed, []);
  assert.equal(ciRuns(), 1, 'the untouched project is checked once');
});

test('with that line in .npmrc the same project gets its upgrades', { timeout: 180_000 }, async () => {
  const out = await plan(BROKEN, { other: '1.0.1', more: '1.0.1' }, 'legacy-peer-deps=true\n');
  assert.deepEqual(out.plan?.upgrades.map((u) => [u.name, u.to]).sort(), [['more', '1.0.1'], ['other', '1.0.1']]);
  assert.equal(ciRuns(), 0);
});

test('in a healthy project only the upgrade that really conflicts is left out', { timeout: 180_000 }, async () => {
  const out = await plan({ ...BROKEN, host: '1.0.0' }, { host: '1.1.0', other: '1.0.1' });
  assert.deepEqual(out.plan?.upgrades.map((u) => u.name), ['other']);
  assert.deepEqual(out.plan.listed.map((p) => [p.name, p.reason]), [['host', 'peer dependency conflict (ERESOLVE): plugin 1.0.0 (in your package.json) asks for host ~1.0.0']]);
  assert.equal(ciRuns(), 1);
});

test('no extra npm call when no upgrade conflicts', { timeout: 180_000 }, async () => {
  const out = await plan({ ...BROKEN, host: '1.0.0' }, { other: '1.0.1' });
  assert.deepEqual(out.plan?.upgrades.map((u) => u.name), ['other']);
  assert.equal(ciRuns(), 0);
});
