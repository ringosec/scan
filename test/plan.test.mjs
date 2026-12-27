// The weekly fix plan: advisories to plan.json and its sha256. Offline: fakes, and one run of the real
// modules against a registry and OSV on 127.0.0.1.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { openFixPr } from '../src/fix/open.mjs';

const load = () => import('../src/fix/plan.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'plan-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
function repo(files) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof content === 'string' ? content : json(content));
  }
  return dir;
}
const NAMES = ['alpha', 'beta', 'gamma', 'old'];
const lock = (names = NAMES) => ({ name: 'app', version: '1.0.0', lockfileVersion: 3, packages: {
  '': { name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])) },
  ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])),
} });
const app = () => repo({ 'package.json': { name: 'app' }, 'package-lock.json': lock() });

const advisory = (name, over = {}) => ({ package: name, version: '1.0.0', id: `GHSA-${name}`, severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: `bad ${name}`, ...over });
const ADVISORIES = [advisory('alpha'), advisory('beta'), advisory('gamma'), advisory('old', { fixed: null })];
const lookup = async () => structuredClone(ADVISORIES);
const files = (tag) => ({ 'package.json': `${tag}-manifest\n`, 'package-lock.json': `${tag}-lock\n` });
// gamma never resolves; without alpha, beta does not either, which leaves that set empty.
const resolveSets = async ({ upgrades }) => ({
  upgraded: upgrades.filter((u) => u.name !== 'gamma').map((u) => ({ ...u, remaining: [] })),
  group: files('group'),
  leaveOneOut: [{ without: 'alpha', includes: [], files: {} }, { without: 'beta', includes: ['alpha'], files: files('no-beta') }],
  dropped: [{ name: 'gamma', target: '1.0.1', reason: 'peer dependency conflict (ERESOLVE)' }],
});
const make = async (over = {}) => (await load()).planFix({ repo: app(), lookup, resolveSets, ...over });

// open.mjs checks hash, paths, sets and index before its first request: reaching it means all passed.
const accepted = (out, index) => assert.rejects(openFixPr({ planText: out.text, planSha256: out.sha256, index, repo: 'o/r', base: 'main',
  baseSha: 'b'.repeat(40), title: 't', body: 'b', token: 'not-a-token', fetch: async () => { throw new Error('reached the API'); } }), /reached the API/);

test('advisories to plan, exact text and hash, every upgrade unsure', async () => {
  const seen = [];
  const out = await make({ resolveSets: async (input) => { seen.push(input.upgrades); return resolveSets(input); } });
  assert.deepEqual(seen[0], ['alpha', 'beta', 'gamma'].map((name) => ({ name, target: '1.0.1', direct: true, fixes: [{ id: `GHSA-${name}`, fixed: '1.0.1' }] })));
  assert.equal(out.text, JSON.stringify(out.plan));
  assert.equal(out.sha256, createHash('sha256').update(out.text).digest('hex'));
  assert.deepEqual(out.plan.group, files('group'));
  assert.deepEqual(out.plan.upgrades.map((u) => [u.name, u.to, u.verdict, u.why]), ['alpha', 'beta'].map((n) => [n, '1.0.1', 'unsure', 'no reachability verdict']));
});

test('dropped by resolve moves to listed with its reason', async () => {
  const { plan } = await make();
  assert.deepEqual(plan.listed.map((p) => [p.name, p.reason]), [['old', 'no-fix'], ['gamma', 'peer dependency conflict (ERESOLVE)']]);
  assert.equal(plan.listed[1].to, '1.0.1');
});

test('open advisories go to resolve, and only the ones that cover the target stay open', async () => {
  const seen = [];
  const { plan } = await make({
    lookup: async () => [advisory('alpha'), advisory('alpha', { id: 'GHSA-stays', fixed: null }), advisory('alpha', { id: 'GHSA-gone', fixed: '2.0.0' })],
    resolveSets: async ({ upgrades }) => {
      seen.push(...upgrades);
      return { upgraded: upgrades.map((u) => ({ ...u, remaining: [], open: ['GHSA-stays'] })), group: files('group'), leaveOneOut: [], dropped: [] };
    },
  });
  assert.deepEqual(seen, [{ name: 'alpha', target: '1.0.1', direct: true, open: ['GHSA-gone', 'GHSA-stays'], fixes: [{ id: 'GHSA-alpha', fixed: '1.0.1' }] }]);
  assert.deepEqual(plan.upgrades[0].open.map((a) => a.id), ['GHSA-stays']);
});

test('the plan names the version resolve installed, and resolve gets the closed pairs', async () => {
  const seen = [];
  const { plan } = await make({ closed: ['<!-- ringosec alpha@1.0.2 -->'], resolveSets: async (input) => {
    seen.push([...input.skip]);
    const out = await resolveSets(input);
    return { ...out, upgraded: out.upgraded.map((u) => ({ ...u, target: '1.0.2' })) };
  } });
  assert.deepEqual(seen, [['alpha@1.0.2']]);
  assert.deepEqual(plan.upgrades.map((u) => u.to), ['1.0.2', '1.0.2']);
});

test('each index gives prBody only the upgrades its file set holds; empty sets are left out', async () => {
  const { selectionFor } = await load();
  const { plan } = await make();
  assert.deepEqual(plan.leaveOneOut, [{ without: 'beta', includes: ['alpha'], files: files('no-beta') }]);
  assert.deepEqual(selectionFor(plan, 0).upgrades.map((u) => u.name), ['alpha', 'beta']);
  assert.equal(prBody(selectionFor(plan, 0)).title, 'fix(deps): upgrade 2 packages with known advisories');
  const one = selectionFor(plan, '1', 'none');
  assert.deepEqual(one.upgrades.map((u) => u.name), ['alpha']);
  assert.match(one.listed.find((p) => p.name === 'beta').reason, /tests did not pass/);
  assert.match(prBody(one).body, /<!-- ringosec alpha@1\.0\.1 -->/);
  assert.throws(() => selectionFor(plan, 2), /no file set 2/);
});

test('an upgrade that does not resolve without another is listed as such', async () => {
  const { selectionFor } = await load();
  const { plan } = await make({ resolveSets: async (input) => ({ ...await resolveSets(input),
    leaveOneOut: [{ without: 'alpha', includes: [], files: files('no-alpha') }] }) });
  assert.match(selectionFor(plan, 1).listed.find((p) => p.name === 'beta').reason, /without alpha/);
});

test('a package that does not resolve gives its place to the next one', async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const stuck = (bad) => async ({ upgrades }) => {
    const out = await resolveSets({ upgrades: upgrades.filter((u) => !bad.includes(u.name)) });
    return { ...out, dropped: upgrades.filter((u) => bad.includes(u.name)).map(({ name, target }) => ({ name, target, reason: 'range' })) };
  };
  const run = (bad) => make({ lookup: async () => names.map((n) => advisory(n)), resolveSets: stuck(bad), cap: 5 });
  const { plan } = await run(['a', 'b']);
  assert.deepEqual(plan.upgrades.map((u) => u.name), ['c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(plan.listed.map((u) => [u.name, u.reason]), [['a', 'range'], ['b', 'range'], ['h', 'cap']]);
  // All five at the top stuck: still a plan.
  assert.deepEqual((await run(['a', 'b', 'c', 'd', 'e'])).plan.upgrades.map((u) => u.name), ['f', 'g', 'h']);
});

test('nothing to try: a reason, not a plan', async () => {
  const none = await make({ lookup: async () => [], resolveSets: () => assert.fail('resolve ran') });
  assert.match(none.nothing, /no known advisories/);
  const noFix = await make({ lookup: async () => [advisory('old', { fixed: null, id: 'MAL-1' })], resolveSets: () => assert.fail('resolve ran') });
  assert.match(noFix.nothing, /no advisory has an upgrade/);
  assert.deepEqual(noFix.warnings.map((w) => w.name), ['old']);
  const unresolved = await make({ resolveSets: async ({ upgrades }) => ({ upgraded: [], group: {}, leaveOneOut: [],
    dropped: upgrades.map(({ name, target }) => ({ name, target, reason: 'nope' })) }) });
  assert.match(unresolved.nothing, /could not be resolved/);
  assert.deepEqual(unresolved.listed.map((p) => p.name), ['old', 'alpha', 'beta', 'gamma']);
  for (const out of [none, noFix, unresolved]) assert.deepEqual(['plan' in out, 'text' in out, 'sha256' in out], [false, false, false]);
});

test('same input, byte-identical plan, whatever order OSV answers in', async () => {
  const a = await make();
  const b = await make({ lookup: async () => (await lookup()).reverse() });
  assert.equal(b.text, a.text);
  assert.equal(b.sha256, a.sha256);
});

test('open.mjs accepts every index of the plan', async () => {
  const out = await make();
  await accepted(out, 0);
  await accepted(out, 1);
});

test('the lockfile read: workspace root; never outside the repo or past a shrinkwrap', async () => {
  const seen = [];
  const spy = async (packages) => { seen.push(packages.map((p) => p.name)); return []; };
  const locked = lock(['alpha']);
  locked.packages.pkg = {}; // npm lists each workspace by its folder
  const mono = repo({ 'package.json': { workspaces: ['pkg'] }, 'package-lock.json': locked, 'pkg/package.json': {} });
  await make({ repo: mono, path: 'pkg', lookup: spy });
  assert.deepEqual(seen, [['alpha']]);
  await assert.rejects(make({ path: '..', lookup: spy }), /outside the repo/);
  const linked = repo({ 'package.json': {} });
  symlinkSync(join(app(), 'package-lock.json'), join(linked, 'package-lock.json'));
  await assert.rejects(make({ repo: linked, lookup: spy }), /outside the repo/);
  const wrapped = repo({ 'package-lock.json': lock(), 'npm-shrinkwrap.json': lock() });
  await assert.rejects(make({ repo: wrapped, lookup: spy }), /npm-shrinkwrap\.json is not supported/);
  assert.equal(seen.length, 1, 'nothing was sent for a refused repo');
});

test('with the real modules, against a local registry and OSV', async (t) => {
  let base;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') {
      return send({ results: JSON.parse(body).queries.map((q) => (q.version === '1.0.0' ? { vulns: [{ id: `GHSA-${q.package.name}` }] } : {})) });
    }
    const name = req.url.split('/').pop().replace('GHSA-', '');
    if (req.url.startsWith('/v1/vulns/')) {
      return send({ id: `GHSA-${name}`, affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }] });
    }
    const versions = ['1.0.0', '1.0.1'];
    send({ name, 'dist-tags': { latest: '1.0.1' }, time: Object.fromEntries(versions.map((v) => [v, '2026-01-01T00:00:00.000Z'])),
      versions: Object.fromEntries(versions.map((v) => [v, { name, version: v, dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(name + v).digest('base64')}` } }])) });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  base = `http://127.0.0.1:${server.address().port}`;
  const names = ['alpha', 'beta'];
  const dir = repo({ 'package.json': { name: 'app', version: '1.0.0', dependencies: { alpha: '^1.0.0', beta: '^1.0.0' } }, 'package-lock.json': lock(names) });
  const run = async () => (await load()).planFix({ repo: dir, osv: base, registry: base, cache: mkdtempSync(join(tmp, 'cache-')), now: new Date('2026-06-01T00:00:00Z') });

  const out = await run();
  assert.equal(JSON.parse(out.plan.group['package.json']).dependencies.alpha, '^1.0.1');
  assert.deepEqual(out.plan.leaveOneOut.map((s) => s.includes), [['beta'], ['alpha']]);
  for (const set of [out.plan.group, ...out.plan.leaveOneOut.map((s) => s.files)]) assert.deepEqual(Object.keys(set).sort(), ['package-lock.json', 'package.json']);
  assert.equal((await run()).text, out.text);
  for (const index of [0, 1, 2]) await accepted(out, index);
});
