// A package named in two sections of package.json, or only in peerDependencies: an upgrade removes no entry
// and rewrites no peer range. The real npm CLI against a fake registry and OSV on 127.0.0.1. No internet.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';
import { resolveUpgrades } from '../src/fix/resolve.mjs';

const NOW = new Date('2026-06-01T00:00:00Z');
const OLD = '2026-01-01T00:00:00.000Z';
const tmp = mkdtempSync(join(tmpdir(), 'two-sections-test-'));
const registry = new Map(); // name -> [version]
let server, base;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    const all = registry.get(name);
    if (!all) return send({ error: 'Not found' }, 404);
    send({
      name,
      'dist-tags': { latest: all.at(-1) },
      versions: Object.fromEntries(all.map((v) => [v, { name, version: v, dist: {
        tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}`,
      } }])),
      time: Object.fromEntries(all.map((v) => [v, OLD])),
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

const cache = () => mkdtempSync(join(tmp, 'cache-'));

// Publishes `name` at 1.0.0, writes a repo whose lockfile npm made from it, then publishes the newer versions.
async function repo(names, files, newer = ['1.0.1']) {
  for (const name of names) registry.set(name, ['1.0.0']);
  const dir = mkdtempSync(join(tmp, 'repo-'));
  for (const [file, value] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${JSON.stringify(value, null, 2)}\n`);
  }
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${base}`, `--cache=${cache()}`], { cwd: dir });
  for (const name of names) registry.set(name, ['1.0.0', ...newer]);
  return dir;
}

const resolve = (dir, name, target = '1.0.1') => resolveUpgrades({
  repo: dir, upgrades: [{ name, target, direct: true }], registry: base, osv: base, cache: cache(), now: NOW,
});
const installed = (files, name) => JSON.parse(files['package-lock.json']).packages[`node_modules/${name}`].version;
const app = (sections) => ({ name: 'app', version: '1.0.0', ...sections });

// [sections before, sections after]
const CASES = {
  'dependencies and devDependencies': [
    { dependencies: { pkg: '1.0.0', other: '^1.0.0' }, devDependencies: { pkg: '^1.0.0' } },
    { dependencies: { pkg: '1.0.1', other: '^1.0.0' }, devDependencies: { pkg: '^1.0.1' } },
  ],
  'dependencies and peerDependencies': [
    { dependencies: { pkg: '1.0.0' }, peerDependencies: { pkg: '^1.0.0' }, peerDependenciesMeta: { pkg: { optional: true } } },
    { dependencies: { pkg: '1.0.1' }, peerDependencies: { pkg: '^1.0.0' }, peerDependenciesMeta: { pkg: { optional: true } } },
  ],
  'devDependencies and peerDependencies, as before': [
    { devDependencies: { pkg: '~1.0.0' }, peerDependencies: { pkg: '^1.0.0' } },
    { devDependencies: { pkg: '~1.0.1' }, peerDependencies: { pkg: '^1.0.0' } },
  ],
};

for (const [title, [from, to]] of Object.entries(CASES)) {
  test(title, { timeout: 180_000 }, async () => {
    const out = await resolve(await repo(['pkg', 'other'], { 'package.json': app(from) }, ['1.0.1']), 'pkg');
    assert.deepEqual(out.dropped, []);
    assert.deepEqual(JSON.parse(out.group['package.json']), app(to));
    assert.equal(installed(out.group, 'pkg'), '1.0.1');
  });

  test(`workspace: ${title}`, { timeout: 180_000 }, async () => {
    const member = (sections) => ({ name: 'a', version: '1.0.0', ...sections });
    const dir = await repo(['pkg', 'other'], {
      'package.json': { name: 'mono', version: '1.0.0', workspaces: ['packages/*'] },
      'packages/a/package.json': member(from),
    });
    const out = await resolve(dir, 'pkg');
    assert.deepEqual(out.dropped, []);
    assert.deepEqual(Object.keys(out.group).sort(), ['package-lock.json', 'packages/a/package.json']);
    assert.deepEqual(JSON.parse(out.group['packages/a/package.json']), member(to));
    assert.equal(installed(out.group, 'pkg'), '1.0.1');
  });
}

test('only peerDependencies: the range stays, the lockfile moves, and the PR says consumers choose', { timeout: 180_000 }, async () => {
  const dir = await repo(['peered'], { 'package.json': app({ peerDependencies: { peered: '^1.0.0' } }) });
  const lookup = async () => [{ package: 'peered', version: '1.0.0', id: 'GHSA-test-peer', severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 'x' }];
  const { plan } = await planFix({ repo: dir, lookup, registry: base, osv: base, cache: cache(), now: NOW });
  assert.deepEqual(Object.keys(plan.group), ['package-lock.json']);
  assert.equal(installed(plan.group, 'peered'), '1.0.1');
  assert.match(prBody(selectionFor(plan, 0)).body, /peerDependencies keeps `\^1\.0\.0`.*only the lockfile.*can still install an affected version/);
});

for (const [range, told] of [['1.0.0', true], ['^1.0.0', true], ['>=1.0.1', false]]) {
  test(`devDependencies and a peer range of ${range}: the PR ${told ? 'says consumers can still get the old version' : 'has nothing to say about it'}`, { timeout: 180_000 }, async () => {
    const dir = await repo(['both'], { 'package.json': app({ devDependencies: { both: '1.0.0' } }) });
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(app({ devDependencies: { both: '1.0.0' }, peerDependencies: { both: range } }), null, 2)}\n`);
    const lookup = async () => [{ package: 'both', version: '1.0.0', id: 'GHSA-test-both', severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 'x' }];
    const { plan } = await planFix({ repo: dir, lookup, registry: base, osv: base, cache: cache(), now: NOW });
    assert.deepEqual(JSON.parse(plan.group['package.json']), app({ devDependencies: { both: '1.0.1' }, peerDependencies: { both: range } }));
    const { body } = prBody(selectionFor(plan, 0));
    assert.doesNotMatch(body, /no other section/);
    if (told) assert.ok(body.includes(`peerDependencies keeps \`${range}\`: the new version is only for your own development. People who install your package can still install an affected version.`), body);
    else assert.doesNotMatch(body, /peerDependencies keeps/);
  });
}

for (const [title, sections] of Object.entries({
  'only peerDependencies': { peerDependencies: { narrow: '~1.0.0' } },
  'dependencies and peerDependencies': { dependencies: { narrow: '1.0.0' }, peerDependencies: { narrow: '1.0.0' } },
})) {
  test(`${title}: a peer range that does not allow the fix leaves the upgrade out`, { timeout: 180_000 }, async () => {
    const out = await resolve(await repo(['narrow'], { 'package.json': app(sections) }, ['1.1.0']), 'narrow', '1.1.0');
    assert.deepEqual(out.group, {});
    assert.deepEqual(out.upgraded, []);
    assert.match(out.dropped[0].reason, /^the peerDependencies range "~?1\.0\.0" does not allow 1\.1\.0/);
  });
}
