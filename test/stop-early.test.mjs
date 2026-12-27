// The tests do not run for a weekly PR that open() would not write. The plan job is real, with the real npm CLI
// against a fake registry on 127.0.0.1; GitHub and OSV are stand-ins.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';
import { openFixPr } from '../src/fix/open.mjs';

const id = (c) => c.repeat(40);
const [BASE, HEAD] = ['b', 'a'].map(id);
const PR = 'https://github.com/o/r/pull/7';
const TODO = '. Merge it, or close it to skip these upgrades';
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
const sum = (algorithm, text) => createHash(algorithm).update(text).digest('hex');
const listed = (files) => Object.entries(files).map(([filename, text]) => (
  { filename, status: 'modified', sha: sum('sha1', `blob ${Buffer.byteLength(text)}\0${text}`) }));

const ours = {
  sha: HEAD, author: { login: 'github-actions[bot]', id: 41898282 }, committer: { login: 'web-flow' },
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } }, parents: [{ sha: id('0') }],
};
const theirs = { ...ours, author: { login: 'owner', id: 1 }, commit: { message: 'edit', verification: { verified: false } } };
const OLD = { 'package.json': 'old\n', 'package-lock.json': 'old lock\n' };

// What GitHub holds. `head`: the branch exists. `days`: the age of an open PR from it.
const state = (over) => ({ head: true, days: 20, into: 'main', commits: [ours], files: OLD, ...over });

function github({ head, days, into, commits, files, merged, branch = 'ringosec/fix', down, mergeable = true }, calls) {
  return (url, { method = 'GET', body } = {}) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/repos/o/r', '') || '/';
    calls.push(`${method} ${path}`);
    if (down && path.startsWith('/git/ref/')) return Response.json({ message: 'down' }, { status: 503 });
    if (path === '/graphql') {
      return Response.json({ data: body.includes('createCommitOnBranch') ? { createCommitOnBranch: { commit: { oid: id('c') } } } : { updateRefs: {} } });
    }
    if (method !== 'GET') return Response.json({ number: 7, html_url: PR });
    if (path === '/') return Response.json({ node_id: 'R', default_branch: 'main' });
    if (path === '/pulls') {
      if (!searchParams.get('head')?.endsWith(`:${branch}`)) return Response.json([]);
      const pr = { number: 7, html_url: PR, user: ours.author, base: { ref: into }, head: { sha: HEAD, repo: { full_name: 'o/r' } }, body: '' };
      if (searchParams.get('state') === 'closed') return Response.json(merged ? [{ ...pr, merged_at: daysAgo(3), closed_at: daysAgo(3) }] : []);
      return Response.json(days === undefined ? [] : [{ ...pr, created_at: daysAgo(days) }]);
    }
    if (path === '/pulls/7') return Response.json({ number: 7, mergeable });
    if (path === '/pulls/7/files') return Response.json(listed(files));
    if (path === `/git/ref/heads/${branch}` && head) return Response.json({ object: { sha: HEAD } });
    if (path === `/compare/${BASE}...${HEAD}`) return Response.json({ total_commits: commits.length, commits, files: listed(files) });
    if (path.startsWith('/rules/')) return Response.json([]);
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
}

const tmp = mkdtempSync(join(tmpdir(), 'ringosec-stop-'));
let server, base, cache;

before(async () => {
  server = createServer((req, res) => {
    const versions = ['1.0.0', '1.0.1'].map((version) => [version, {
      name: 'alpha', version,
      dist: { tarball: `${base}/alpha/-/alpha-${version}.tgz`, integrity: `sha512-${createHash('sha512').update(version).digest('base64')}` },
    }]);
    const found = req.url.startsWith('/alpha');
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found ? {
      name: 'alpha', 'dist-tags': { latest: '1.0.1' }, versions: Object.fromEntries(versions),
      time: { '1.0.0': '2026-01-01T00:00:00.000Z', '1.0.1': '2026-01-01T00:00:00.000Z' },
    } : {}));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  cache = process.env.npm_config_cache;
  process.env.npm_config_cache = join(tmp, 'cache');
});

after(() => {
  server.closeAllConnections();
  server.close();
  if (cache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = cache;
  rmSync(tmp, { recursive: true, force: true });
});

async function plan(t, on, { dryRun = 'false', folder = '.' } = {}) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  const at = (name) => join(dir, name);
  const json = (name, value) => writeFileSync(at(name), JSON.stringify(value));
  mkdirSync(at(folder), { recursive: true });
  json(join(folder, 'package.json'), { name: 'app', version: '1.0.0', dependencies: { alpha: '^1.0.0' } });
  json(join(folder, 'package-lock.json'), {
    name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { alpha: '^1.0.0' } },
      'node_modules/alpha': { version: '1.0.0', resolved: `${base}/alpha/-/alpha-1.0.0.tgz` },
    },
  });
  writeFileSync(at(join(folder, '.npmrc')), `registry=${base}/\n`);
  json('event.json', { repository: { default_branch: 'main' } });
  writeFileSync(at('summary'), '');
  writeFileSync(at('output'), '');
  const logged = [], calls = [];
  const real = globalThis.fetch, answer = github(on, calls);
  t.mock.method(console, 'log', (line) => logged.push(line));
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === '127.0.0.1') return real(url, init);
    if (pathname === '/v1/querybatch') {
      return Response.json({ results: JSON.parse(init.body).queries.map((q) => (q.version === '1.0.0' ? { vulns: [{ id: 'GHSA-a' }] } : {})) });
    }
    if (pathname === '/v1/vulns/GHSA-a') {
      const events = [{ introduced: '0' }, { fixed: '1.0.1' }];
      return Response.json({ id: 'GHSA-a', affected: [{ package: { ecosystem: 'npm', name: 'alpha' }, ranges: [{ type: 'SEMVER', events }] }] });
    }
    assert.equal(hostname, 'api.github.com');
    return answer(url, init);
  });
  const code = process.exitCode;
  await runFix({
    RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: at('plan.json'), RINGOSEC_DRY_RUN: dryRun, GITHUB_WORKSPACE: dir, INPUT_PATH: folder,
    GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: 'main', GITHUB_SHA: BASE, GITHUB_EVENT_PATH: at('event.json'), GITHUB_TOKEN: 't',
    GITHUB_STEP_SUMMARY: at('summary'), GITHUB_OUTPUT: at('output'),
  });
  const failed = process.exitCode !== code;
  process.exitCode = code;
  t.mock.restoreAll();
  assert.equal(failed, false, logged.join('\n'));
  assert.ok(calls.every((c) => c.startsWith('GET ')), 'the plan job only reads');
  const tested = /^plan-sha256=[0-9a-f]{64}$/m.test(readFileSync(at('output'), 'utf8'));
  assert.equal(existsSync(at('plan.json')), tested, 'a plan file without its hash, or the other way round');
  return { log: logged.join('\n'), summary: readFileSync(at('summary'), 'utf8'), tested, group: tested && JSON.parse(readFileSync(at('plan.json'), 'utf8')).group };
}

async function open(on, group) {
  const calls = [], planText = JSON.stringify({ group, leaveOneOut: [] });
  const out = await openFixPr({
    planText, planSha256: sum('sha256', planText), index: '0', repo: 'o/r', base: 'main', baseSha: BASE,
    title: 'T', body: 'B', token: 't', api: 'http://127.0.0.1:1', fetch: async (...a) => github(on, calls)(...a),
  });
  return { ...out, wrote: calls.some((c) => !c.startsWith('GET ')) };
}

test('nothing on GitHub yet: the tests run', async (t) => {
  const r = await plan(t, state({ head: false, days: undefined }));
  assert.deepEqual([r.tested, r.log, r.summary], [true, 'ringosec: 1 upgrade(s) to test', '']);
});

test('each reason open() would write nothing stops the run before the tests, in green, and open() still says it', async (t) => {
  const { group } = await plan(t, state(), { dryRun: 'true' });
  const edited = 'ringosec/fix has a commit that is not ours; merge or delete the branch to resume';
  for (const [level, on, line] of [
    ['notice', state({ days: 2 }), `the open PR is under 6 days old: ${PR}${TODO}`],
    ['notice', state({ files: group }), `the open PR already has the same files: ${PR}${TODO}`],
    ['warning', state({ commits: [ours, theirs] }), `${edited}: ${PR}`],
    ['warning', state({ commits: [theirs], days: undefined }), edited],
    ['warning', state({ into: 'next' }), `#7 from ringosec/fix targets another base branch: ${PR} (close or merge it first)`],
  ]) {
    const r = await plan(t, on);
    assert.equal(r.tested, false, line);
    assert.equal(r.log, `::${level} title=ringosec::the tests did not run: ${line}`);
    assert.equal(r.summary.trim(), `ringosec: the tests did not run: ${line}`);
    const out = await open(on, group);
    assert.equal(out.result, level === 'warning' ? 'refused' : 'unchanged', line);
    assert.ok(line.startsWith(out.reason), out.reason);
    assert.equal(out.wrote, false, line);
  }
});

test('a folder whose upgrades sit on the shared branch: stopped too', async (t) => {
  const r = await plan(t, state({ files: { 'web/package-lock.json': 'x' } }), { folder: 'web' });
  assert.equal(r.tested, false);
  assert.equal(r.log, `::notice title=ringosec::the tests did not run: #7 on ringosec/fix already holds this folder; merge or close it first: ${PR}`);
});

test('an older PR with other files, a young one with a conflict, or a branch left by a merged PR: the tests run and open() writes', async (t) => {
  for (const on of [state(), state({ days: 2, mergeable: false }), state({ days: undefined, merged: true, commits: [theirs] })]) {
    const r = await plan(t, on);
    assert.equal(r.tested, true, r.log);
    assert.equal(r.log, 'ringosec: 1 upgrade(s) to test');
    assert.equal((await open(on, r.group)).wrote, true);
  }
});

test('a dry run always tests, and a check that fails stops nothing', async (t) => {
  assert.equal((await plan(t, state({ days: 2 }), { dryRun: 'true' })).tested, true);
  const r = await plan(t, state({ down: true }));
  assert.equal(r.tested, true);
  assert.match(r.log, /^ringosec: the open PR was not checked: .*503/m);
});
