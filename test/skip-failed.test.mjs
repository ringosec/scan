// An upgrade whose tests failed is left out of the next run, until the package or the code changes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pastFailures, readFailed } from '../src/fix/past.mjs';
import { planFix } from '../src/fix/plan.mjs';

const temp = [];
const servers = [];
after(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
  for (const server of servers) server.close();
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'skip-failed-'));
  temp.push(dir);
  return dir;
};

// The planner

const lock = (names) => ({
  name: 'app',
  version: '1.0.0',
  lockfileVersion: 3,
  packages: {
    '': { name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])) },
    ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])),
  },
});
const app = (names) => {
  const dir = folder();
  writeFileSync(join(dir, 'package.json'), JSON.stringify(lock(names).packages['']));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock(names)));
  return dir;
};
const advisory = (name, over) => ({
  package: name, version: '1.0.0', id: `GHSA-${name}`, severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: name, ...over,
});
const plan = async (advisories, failed, resolveSets) => {
  const names = advisories.map((a) => a.package);
  const files = { 'package.json': '{}', 'package-lock.json': '{}' };
  const out = await planFix({
    repo: app(names),
    failed,
    lookup: async () => structuredClone(advisories),
    resolveSets: resolveSets ?? (async ({ upgrades }) => ({
      upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), group: files, leaveOneOut: [], dropped: [],
    })),
  });
  return {
    upgrades: (out.plan?.upgrades ?? []).map((u) => u.name),
    listed: Object.fromEntries((out.plan?.listed ?? out.listed).map((p) => [p.name, p.reason])),
  };
};
const once = (name, over) => ({ name, from: ['1.0.0'], to: '1.0.1', ...over });

test('an upgrade that failed before is listed, and the rest still go in', async () => {
  const got = await plan([advisory('bad'), advisory('good')], [once('bad')]);
  assert.deepEqual(got, { upgrades: ['good'], listed: { bad: 'failed' } });
});

test('when every upgrade failed before, there is no PR and each is still listed', async () => {
  assert.deepEqual(await plan([advisory('bad')], [once('bad')]), { upgrades: [], listed: { bad: 'failed' } });
});

test('a new version, or another version installed, is tried again', async () => {
  assert.deepEqual((await plan([advisory('a')], [once('a', { to: '1.0.2' })])).upgrades, ['a']);
  assert.deepEqual((await plan([advisory('a')], [once('a', { from: ['0.9.0'] })])).upgrades, ['a']);
});

test('malware and critical advisories are never held back', async () => {
  for (const severity of ['CRITICAL', 'MALWARE']) {
    assert.deepEqual((await plan([advisory('a', { severity })], [once('a')])).upgrades, ['a'], severity);
  }
});

test('a target that moves onto the failed version is listed as failed, not as a closed PR', async () => {
  let skipped;
  const got = await plan([advisory('a'), advisory('b')], [once('a', { to: '1.0.5' })], async ({ upgrades, skip }) => {
    skipped = [...skip];
    return {
      upgraded: upgrades.filter((u) => u.name !== 'a').map((u) => ({ ...u, remaining: [] })),
      group: { 'package.json': '{}', 'package-lock.json': '{}' },
      leaveOneOut: [],
      dropped: upgrades.filter((u) => u.name === 'a').map((u) => ({ name: 'a', target: '1.0.5', reason: 'closed' })),
    };
  });
  assert.ok(skipped.includes('a@1.0.5'));
  assert.deepEqual(got, { upgrades: ['b'], listed: { a: 'failed' } });
});

// Reading the saved results

const zip = (text) => {
  const dir = folder();
  writeFileSync(join(dir, 'results.json'), text);
  execFileSync('zip', ['-q', 'r.zip', 'results.json'], { cwd: dir });
  return readFileSync(join(dir, 'r.zip'));
};
const saved = (upgrades, over) => JSON.stringify({ schemaVersion: 1, testCommand: 'npm test', upgrades, ...over });
const failedRow = (over) => ({ name: 'bad', from: ['1.0.0'], to: '1.0.1', result: 'tests failed', ...over });

// Each run: { text, sha, over, compare }. Newest first, as GitHub sends them.
async function github(runs, { status = 200 } = {}) {
  const asked = [];
  const server = createServer((req, res) => {
    asked.push({ url: req.url, auth: req.headers.authorization });
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url, 'http://x');
    const n = Number(url.pathname.match(/\d+/)?.[0]);
    if (url.pathname.startsWith('/blob/')) { res.writeHead(200); return res.end(zip(runs[n].text)); }
    if (status !== 200) return json(status, { message: 'no' });
    if (url.pathname.endsWith('/zip')) { res.writeHead(302, { location: `/blob/${n}` }); return res.end(); }
    if (url.pathname.includes('/compare/')) {
      const run = runs.find((r) => url.pathname.includes(`/compare/${r.sha}...`));
      return json(200, run.compare ?? { status: 'identical', files: [] });
    }
    return json(200, {
      artifacts: runs.map((r, i) => ({
        id: i, name: url.searchParams.get('name'), expired: false, size_in_bytes: 500,
        created_at: `2026-12-${20 - i}T00:00:00Z`,
        workflow_run: { head_branch: 'main', head_sha: r.sha, repository_id: 1, head_repository_id: 1 },
        ...r.over,
      })),
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  const api = `http://127.0.0.1:${server.address().port}`;
  return { asked, read: () => pastFailures({ api, repo: 'o/r', token: 't', name: 'results-ringosec-plan', branch: 'main', sha: 'f'.repeat(40), testCommand: 'npm test' }) };
}
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

test('a failure on the same code is read, and the token stays with the API', async () => {
  const hub = await github([{ sha: A, text: saved([failedRow()]) }]);
  assert.deepEqual(await hub.read(), [once('bad')]);
  assert.equal(hub.asked.find((a) => a.url.startsWith('/blob/')).auth, undefined);
});

test('a failed install ran no tests: it is tried again, and an older verdict still counts', async () => {
  const noInstall = { sha: A, text: saved([failedRow({ result: 'npm ci failed' })]) };
  const older = (result) => ({ sha: B, text: saved([failedRow({ result })]) });
  assert.deepEqual(await (await github([noInstall])).read(), []);
  assert.deepEqual(await (await github([noInstall, older('passed')])).read(), []);
  assert.deepEqual(await (await github([noInstall, older('tests failed')])).read(), [once('bad')]);
});

test('changed code is tried again, a change to Markdown only is not', async () => {
  const run = (filename, over) => [{ sha: A, text: saved([failedRow()]), compare: { status: 'ahead', files: [{ filename }], ...over } }];
  assert.equal((await (await github(run('src/a.js'))).read()).length, 0);
  assert.equal((await (await github(run('README.md'))).read()).length, 1);
  assert.equal((await (await github(run('README.md', { status: 'diverged' }))).read()).length, 0);
});

test('unknown holds nothing back, and a newer pass beats an older failure', async () => {
  assert.deepEqual(await (await github([{ sha: A, text: saved([failedRow({ result: 'unknown' })]) }])).read(), []);
  const hub = await github([
    { sha: A, text: saved([failedRow({ result: 'passed' })]) },
    { sha: B, text: saved([failedRow()]) },
  ]);
  assert.deepEqual(await hub.read(), []);
});

test('another test command, a fork, another branch or an expired file is ignored', async () => {
  const text = saved([failedRow()]);
  const from = (over) => ({ workflow_run: { head_branch: 'main', head_sha: A, repository_id: 1, head_repository_id: 1, ...over } });
  for (const run of [
    { text: saved([failedRow()], { testCommand: 'npm run other' }) },
    { text, over: from({ head_repository_id: 2 }) },
    { text, over: from({ head_branch: 'topic' }) },
    { text, over: { expired: true } },
    { text, over: { size_in_bytes: 5e6 } },
  ]) assert.deepEqual(await (await github([{ sha: A, ...run }])).read(), []);
});

test('a broken file is ignored', async () => {
  for (const text of ['not json', 'null', '[]', '{"schemaVersion":1}', saved([failedRow()], { schemaVersion: 2 }),
    saved([null, failedRow({ name: 'a\n::error::x' }), failedRow({ to: '$(id)' }), failedRow({ from: 'x' })])]) {
    assert.deepEqual(await (await github([{ sha: A, text }])).read(), [], text);
  }
});

test('without permission the plan is what it is today', async () => {
  assert.deepEqual(await (await github([], { status: 403 })).read(), []);
  for (const text of [undefined, '', 'nope', '{}', '[{"name":"$(id)","from":["1.0.0"],"to":"1.0.1"}]']) assert.deepEqual(readFailed(text), []);
  assert.deepEqual(readFailed(JSON.stringify([once('a')])), [once('a')]);
});

// The workflow

test('only the job that reads old results takes its permissions from the caller', () => {
  const text = readFileSync(new URL('../.github/workflows/fix.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /^permissions:/m);
  const jobs = text.slice(text.search(/^jobs:/m)).split(/^ {2}(?=[\w-]+:\n)/m).slice(1);
  const without = jobs.filter((job) => !/^ {4}permissions:/m.test(job));
  assert.deepEqual(without.map((job) => job.split(':')[0]), ['past']);
  assert.doesNotMatch(without[0], /actions\/checkout|\brun:/);
  assert.match(without[0], /github\.event_name != 'workflow_dispatch'/);
});
