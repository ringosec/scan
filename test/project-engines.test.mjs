// A project whose own rules refuse this npm or Node is told so once; no upgrade is blamed for it.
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

const tmp = mkdtempSync(join(tmpdir(), 'project-engines-test-'));
const log = join(tmp, 'npm.log');
const PATH = process.env.PATH;
// `needy` 1.0.1 runs on no Node there is.
const registry = {
  other: { '1.0.0': {}, '1.0.1': {} },
  needy: { '1.0.0': {}, '1.0.1': { engines: { node: '>=999' } } },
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


const STRICT = 'engine-strict=true\n';
const upgrades = { other: '1.0.1', needy: '1.0.1' };

// `rules` are the project's own fields; they are written after the lockfile, so npm can make that one.
async function plan(rules, npmrc, targets = { other: '1.0.1' }) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  const cache = mkdtempSync(join(tmp, 'cache-'));
  const dependencies = { other: '1.0.0', needy: '1.0.0' };
  const manifest = { name: 'app', version: '1.0.0', dependencies };
  writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest));
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${base}`, `--cache=${cache}`], { cwd: repo });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ ...manifest, ...rules }));
  if (npmrc) writeFileSync(join(repo, '.npmrc'), npmrc);
  writeFileSync(log, '');
  const lookup = async () => Object.entries(targets).map(([name, fixed]) => ({
    package: name, version: '1.0.0', id: `GHSA-${name}`, severity: 'HIGH', fixed, relation: 'direct', summary: 'bad',
  }));
  return planFix({ repo, lookup, registry: base, osv: base, cache, now: new Date('2026-06-01T00:00:00Z') });
}
const npmRule = (version, more) => ({ devEngines: { packageManager: { name: 'npm', version, ...more } } });
const names = (out) => out.plan?.upgrades.map((u) => u.name);
const slow = { timeout: 180_000 };

test('devEngines asks for another npm: one reason, no upgrade blamed, no value printed', slow, async () => {
  const out = await plan(npmRule('^1.2.3'));
  assert.match(out.nothing, /another npm version.*devEngines/);
  assert.doesNotMatch(out.nothing, /1\.2\.3/);
  assert.deepEqual(out.listed, []);
});

test('devEngines asks for another Node: the reason names .nvmrc', slow, async () => {
  const out = await plan({ devEngines: { runtime: { name: 'node', version: '^1.2.3' } } });
  assert.match(out.nothing, /another Node version.*\.nvmrc.*\.node-version/);
  assert.deepEqual(out.listed, []);
});

test('devEngines that fits, or only warns, still plans', slow, async () => {
  assert.deepEqual(names(await plan(npmRule('>=1'))), ['other']);
  assert.deepEqual(names(await plan(npmRule('^1.2.3', { onFail: 'warn' }))), ['other']);
});

test('engine-strict and a project range without this Node: the reason names .nvmrc', slow, async () => {
  const out = await plan({ engines: { node: '^1.2.3' } }, STRICT);
  assert.match(out.nothing, /another Node version.*\.nvmrc.*\.node-version/);
  assert.doesNotMatch(out.nothing, /1\.2\.3/);
  assert.deepEqual(out.listed, []);
});

test('the same range without engine-strict still plans, with no extra npm call', slow, async () => {
  assert.deepEqual(names(await plan({ engines: { node: '^1.2.3' } })), ['other']);
  assert.equal(ciRuns(), 0);
});

test('one upgrade that needs a newer Node is still left out alone', slow, async () => {
  const out = await plan({ engines: { node: '>=1' } }, STRICT, upgrades);
  assert.deepEqual(names(out), ['other']);
  assert.deepEqual(out.plan.listed.map((p) => [p.name, p.reason]), [['needy', 'does not support this Node version (EBADENGINE)']]);
});
