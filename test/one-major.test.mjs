// "Try one major upgrade on its own": off unless asked for, one direct dependency at a time, on its own branch.
// Real npm against a local registry; only the advisory answers are made up.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const NOW = new Date('2026-06-01T00:00:00Z');
const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-05-30T00:00:00.000Z'; // 2 days before NOW

const tmp = mkdtempSync(join(tmpdir(), 'one-major-test-'));
let server, base;
const registry = new Map(); // name -> { version: { time, ...manifest } }
const advisories = new Map(); // "name@version" -> id
const fixes = new Map(); // id -> { name, fixed }
const requests = [];

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(req.url);
    const send = (json, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    if (req.url === '/v1/querybatch') {
      return send({ results: JSON.parse(body).queries.map((q) => {
        const id = advisories.get(`${q.package.name}@${q.version}`);
        return id ? { vulns: [{ id }] } : {};
      }) });
    }
    if (req.url.startsWith('/v1/vulns/')) {
      const id = req.url.split('/').pop();
      const fix = fixes.get(id);
      return send({ id, ...(fix && { affected: [{ package: { ecosystem: 'npm', name: fix.name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: fix.fixed }] }] }] }) });
    }
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    const versions = registry.get(name);
    if (!versions) return send({ error: 'Not found' }, 404);
    const all = Object.keys(versions);
    send({
      name,
      'dist-tags': { latest: all.at(-1) },
      versions: Object.fromEntries(all.map((v) => {
        const { time, ...manifest } = versions[v];
        return [v, { name, version: v, ...manifest, dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}` } }];
      })),
      time: Object.fromEntries(all.map((v) => [v, versions[v].time])),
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

const publish = (name, version, manifest = {}, time = OLD) => registry.set(name, { ...registry.get(name), [version]: { time, ...manifest } });
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const write = (dir, files) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof content === 'string' ? content : json(content));
  }
};
const snapshot = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort().map((f) => [f, readFileSync(f, 'utf8')]));

// A repo whose lockfile npm itself wrote, from what the registry holds right now.
async function repo(files) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  write(dir, files);
  const at = Object.keys(files).includes('app/package.json') && !files['package.json'] ? join(dir, 'app') : dir;
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false', '--legacy-peer-deps=false',
    `--registry=${base}`, `--cache=${mkdtempSync(join(tmp, 'cache-'))}`], { cwd: at });
  return dir;
}



const T = { timeout: 180_000 };
const vulnerable = (name, version, fixed) => {
  const id = `GHSA-${name}`;
  advisories.set(`${name}@${version}`, id);
  fixes.set(id, { name, fixed });
};
const plan = async (dir, over = {}) => (await import('../src/fix/plan.mjs')).planFix(
  { repo: dir, registry: base, osv: base, cache: mkdtempSync(join(tmp, 'cache-')), now: NOW, ...over });
const picked = (out) => (out.plan?.upgrades ?? []).map((u) => `${u.name}@${u.to}`);
const reason = (out, name) => (out.plan?.listed ?? out.listed).find((l) => l.name === name)?.reason;
const app = (dependencies, more = {}) => ({ 'package.json': { name: 'app', version: '1.0.0', private: true, dependencies, ...more } });

test('off: a major is only listed, as before', T, async () => {
  publish('off-a', '1.0.0'); publish('off-a', '2.0.0');
  vulnerable('off-a', '1.0.0', '2.0.0');
  const out = await plan(await repo(app({ 'off-a': '^1.0.0' })));
  assert.deepEqual(picked(out), []);
  assert.equal(reason(out, 'off-a'), 'major');
});

for (const [n, spec] of ['^1.0.0', '1.0.0', '~1.0.0', '^1', '1.x'].entries()) {
  test(`on: ${spec} in package.json moves to the new major`, T, async () => {
    const name = `range-${n}`;
    publish(name, '1.0.0'); publish(name, '2.0.0');
    vulnerable(name, '1.0.0', '2.0.0');
    const out = await plan(await repo(app({ [name]: spec })), { major: true });
    assert.deepEqual(picked(out), [`${name}@2.0.0`]);
    assert.equal(out.plan.major, true);
    const style = /^[~^]?(?=\d+\.\d+\.\d+$)/.exec(spec)?.[0] ?? '^';
    assert.equal(JSON.parse(out.plan.group['package.json']).dependencies[name], `${style}2.0.0`);
    const lock = JSON.parse(out.plan.group['package-lock.json']);
    assert.equal(lock.packages[`node_modules/${name}`].version, '2.0.0');
    assert.equal(lock.packages[''].dependencies[name], `${style}2.0.0`);
  });
}

test('on: one major only, and the weekly PR keeps the rest', T, async () => {
  for (const name of ['two-a', 'two-b']) { publish(name, '1.0.0'); publish(name, '2.0.0'); vulnerable(name, '1.0.0', '2.0.0'); }
  publish('minor-a', '1.0.0'); publish('minor-a', '1.1.0');
  vulnerable('minor-a', '1.0.0', '1.1.0');
  const dir = await repo(app({ 'two-a': '^1.0.0', 'two-b': '^1.0.0', 'minor-a': '1.0.0' }));
  const on = await plan(dir, { major: true });
  assert.equal(picked(on).length, 1);
  assert.match(picked(on)[0], /^two-[ab]@2\.0\.0$/);
  assert.equal(JSON.parse(on.plan.group['package.json']).dependencies['minor-a'], '1.0.0');
  assert.deepEqual(picked(await plan(dir)), ['minor-a@1.1.0']);
});

test('0.0.3 to 0.0.4 goes to the major job, 0.1.3 to 0.1.4 to the weekly one', T, async () => {
  for (const [name, from, to] of [['zero-zero', '0.0.3', '0.0.4'], ['zero-one', '0.1.3', '0.1.4']]) {
    publish(name, from); publish(name, to);
    vulnerable(name, from, to);
  }
  const dir = await repo(app({ 'zero-zero': '^0.0.3', 'zero-one': '0.1.3' }));
  const weekly = await plan(dir);
  assert.deepEqual([picked(weekly), reason(weekly, 'zero-zero')], [['zero-one@0.1.4'], 'major']);
  const major = await plan(dir, { major: true });
  assert.deepEqual(picked(major), ['zero-zero@0.0.4']);
  assert.equal(JSON.parse(major.plan.group['package.json']).dependencies['zero-zero'], '^0.0.4');
});

test('on: when the first cannot be installed, the next one is tried', T, async () => {
  for (const name of ['next-a', 'next-b']) { publish(name, '1.0.0'); vulnerable(name, '1.0.0', '2.0.0'); }
  publish('next-a', '2.0.0', { dependencies: { 'not-there': '1.0.0' } });
  publish('next-b', '2.0.0');
  const out = await plan(await repo(app({ 'next-a': '^1.0.0', 'next-b': '^1.0.0' })), { major: true });
  assert.deepEqual(picked(out), ['next-b@2.0.0']);
});

test('on: a version younger than 7 days is not used', T, async () => {
  publish('young-a', '1.0.0'); publish('young-a', '2.0.0', {}, NEW);
  vulnerable('young-a', '1.0.0', '2.0.0');
  assert.deepEqual(picked(await plan(await repo(app({ 'young-a': '^1.0.0' })), { major: true })), []);
});

test('on: a package you do not depend on yourself is not moved', T, async () => {
  publish('deep-a', '1.0.0'); publish('deep-a', '2.0.0');
  publish('deep-parent', '1.0.0', { dependencies: { 'deep-a': '^1.0.0' } });
  vulnerable('deep-a', '1.0.0', '2.0.0');
  const out = await plan(await repo(app({ 'deep-parent': '1.0.0' })), { major: true });
  assert.deepEqual(picked(out), []);
  assert.equal(reason(out, 'deep-a'), 'major');
});

test('the major PR has its own branch, and the weekly branch is unchanged', async () => {
  const { branchFor, isFixBranch } = await import('../src/fix/open.mjs');
  assert.equal(branchFor(''), 'ringosec/fix');
  assert.equal(branchFor('', true), 'ringosec/major');
  assert.equal(branchFor('app', true), branchFor('app').replace('ringosec/fix', 'ringosec/major'));
  for (const b of [branchFor('', true), branchFor('app', true), branchFor('app')]) assert.ok(isFixBranch(b), b);
  assert.ok(!isFixBranch('ringosec/majority'));
});

// One plan job, with GitHub made up: what it wrote for the next jobs, and the branches it asked about.
async function planJob(t, env) {
  const name = `job-${env.RINGOSEC_MAJOR ?? 'none'}`;
  publish(name, '1.0.0'); publish(name, '1.0.1'); publish(name, '2.0.0');
  vulnerable(name, '1.0.0', env.RINGOSEC_MAJOR === 'true' ? '2.0.0' : '1.0.1');
  const dir = await repo({ ...app({ [name]: '^1.0.0' }), '.npmrc': `registry=${base}/\n` });
  // The registry offers 1.0.1 too, so put the lockfile on the version with the advisory.
  const lockfile = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  const { dist } = (await (await fetch(`${base}/${name}`)).json()).versions['1.0.0'];
  Object.assign(lockfile.packages[`node_modules/${name}`], { version: '1.0.0', resolved: dist.tarball, integrity: dist.integrity });
  write(dir, { 'package-lock.json': lockfile, output: '', summary: '' });
  const heads = [], logged = [], real = globalThis.fetch, code = process.exitCode;
  t.mock.method(console, 'log', (line) => logged.push(line));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === 'api.osv.dev') return real(`${base}${pathname}`, init);
    if (hostname !== 'api.github.com') return real(url, init);
    if (searchParams.get('head')) heads.push(searchParams.get('head').split(':').at(-1));
    return Response.json([]);
  });
  const { runFix } = await import('../src/fix/action.mjs');
  await runFix({
    RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: join(dir, 'plan.json'), GITHUB_WORKSPACE: dir, GITHUB_REPOSITORY: 'o/r',
    GITHUB_REF_NAME: 'main', GITHUB_TOKEN: 't', GITHUB_STEP_SUMMARY: join(dir, 'summary'), GITHUB_OUTPUT: join(dir, 'output'), ...env,
  });
  const failed = process.exitCode !== code;
  process.exitCode = code;
  t.mock.restoreAll();
  assert.equal(failed, false, logged.join('\n'));
  assert.ok(existsSync(join(dir, 'plan.json')), logged.join('\n'));
  return { out: JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')), output: readFileSync(join(dir, 'output'), 'utf8'), heads: [...new Set(heads)] };
}

test('the workflow input: its plan, artifact and branch are apart from the weekly ones', T, async (t) => {
  const { out, output, heads } = await planJob(t, { RINGOSEC_MAJOR: 'true' });
  assert.equal(out.major, true);
  assert.deepEqual(out.upgrades.map((u) => u.to), ['2.0.0']);
  assert.match(output, /^artifact=ringosec-major$/m);
  assert.deepEqual(heads, ['ringosec/major']);
});

test('the workflow input left out: as before', T, async (t) => {
  const { out, output, heads } = await planJob(t, { RINGOSEC_MAJOR: 'false' });
  assert.equal(out.major, undefined);
  assert.deepEqual(out.upgrades.map((u) => u.to), ['1.0.1']);
  assert.doesNotMatch(output, /^artifact=/m);
  assert.deepEqual(heads, ['ringosec/fix']);
});

test('the PR says it is a major upgrade, and only then', async () => {
  const { prBody } = await import('../src/fix/body.mjs');
  const selection = { listed: [], warnings: [], upgrades: [{
    name: 'a', from: ['1.0.0'], to: '2.0.0', verdict: 'unsure', why: 'w', severity: 'high', before: 1, remaining: 0,
    advisories: [{ id: 'GHSA-aaaa-aaaa-aaaa', fixed: '2.0.0' }] }] };
  const major = prBody(selection, { major: true }), weekly = prBody(selection, {});
  assert.match(major.title, /^fix\(deps\): .* to a new major version$/);
  assert.match(major.body, /changelog before you merge/);
  assert.equal(major.body.endsWith(weekly.body), true);
  assert.doesNotMatch(weekly.title + weekly.body, /major/);
});

test('a weekly PR that leaves out a major upgrade of a direct dependency says how to try one', async () => {
  const { prBody, notes } = await import('../src/fix/body.mjs');
  const advisory = (fixed) => [{ id: 'GHSA-aaaa-aaaa-aaaa', fixed }];
  const upgrades = [{ name: 'a', from: ['1.0.0'], to: '1.0.1', verdict: 'unsure', why: 'w', severity: 'high', before: 1, remaining: 0, advisories: advisory('1.0.1') }];
  const left = (over) => [{ name: 'b', from: ['1.0.0'], to: '2.0.0', verdict: 'unsure', why: 'w', severity: 'high', direct: true, reason: 'major', advisories: advisory('2.0.0'), ...over }];
  const body = (listed, run) => prBody({ upgrades, listed, warnings: [] }, run).body;
  const HINT = /\n\nTo try a major upgrade .*docs\/weekly-fix\.md#major-upgrades/;

  assert.match(body(left()), HINT);
  assert.doesNotMatch(body(left(), { major: true }), HINT, 'the major PR itself');
  assert.doesNotMatch(body(left(), { projectUrl: 'https://gitlab.com/a/b' }), HINT, 'GitLab has no major upgrades');
  assert.doesNotMatch(body(left({ direct: false })), HINT, 'only a direct dependency is tried');
  assert.doesNotMatch(body(left({ reason: 'closed' })), HINT);
  assert.doesNotMatch(body([]), HINT);
  assert.doesNotMatch(notes(left(), []), HINT, 'the run log is shared with GitLab');
  assert.match(readFileSync(new URL('../docs/weekly-fix.md', import.meta.url), 'utf8'), /^### Major upgrades$/m, 'the link has a target');
});
