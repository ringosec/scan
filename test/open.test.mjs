import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openFixPr, stopsPr } from '../src/fix/open.mjs';

const BASE = 'b'.repeat(40), HEAD = 'a'.repeat(40), NEW = 'c'.repeat(40), ZERO = '0'.repeat(40);
const TOKEN = 'ghs_test_value_not_real';
const NOW = new Date('2026-12-21T06:17:00Z');
const daysAgo = (n) => new Date(NOW - n * 86_400_000).toISOString();
const blob = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const GROUP = { 'package.json': '{"a":"é"}\n', 'package-lock.json': 'lock-all\n' };
const ONE_OUT = { 'package-lock.json': 'lock-one\n' };
const PLAN = JSON.stringify({ upgraded: [], group: GROUP, leaveOneOut: [{ without: 'x', includes: [], files: ONE_OUT }], dropped: [] });

const ours = (over = {}) => ({
  sha: HEAD,
  author: { login: 'github-actions[bot]', id: 41898282 },
  committer: { login: 'web-flow' },
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } },
  parents: [{ sha: BASE }],
  ...over,
});
const changed = (files) => Object.entries(files).map(([filename, text]) => ({ filename, status: 'modified', sha: blob(text) }));
const openPr = (over = {}) => ({
  number: 7, html_url: 'https://github.com/o/r/pull/7', created_at: daysAgo(10),
  base: { ref: 'main' }, head: { repo: { full_name: 'o/r' } }, ...over,
});

// A fake GitHub. `state.branch` is the head of ringosec/fix; `fail` maps "METHOD path" to [status, message].
function fake({ branch = null, pulls = [], commits = [ours()], files = [], fail = {}, mergeable = true } = {}) {
  const state = { branch, staging: null, calls: [], commit: null, prs: [] };
  const fetch = async (url, { method = 'GET', headers, body }) => {
    const { pathname, searchParams } = new URL(url);
    const data = body ? JSON.parse(body) : undefined;
    const path = pathname.replace(/^\/repos\/o\/r/, '') || '/';
    let key = `${method} ${path}`;
    if (path === '/graphql') key = data.query.includes('createCommitOnBranch') ? 'commit' : 'updateRefs';
    state.calls.push({ key, data, query: Object.fromEntries(searchParams) });
    assert.equal(headers.authorization, `Bearer ${TOKEN}`);
    const reply = (status, value) => new Response(status === 204 ? null : JSON.stringify(value), { status });
    const failed = Object.entries(fail).find(([k]) => key.startsWith(k))?.[1];
    if (failed) return reply(failed[0], { message: failed[1] });
    if (key === 'GET /') return reply(200, { node_id: 'R_1' });
    if (key === 'GET /pulls') return reply(200, pulls);
    if (key === 'GET /pulls/7') return reply(200, { ...pulls[0], mergeable });
    if (key === 'GET /git/ref/heads/ringosec/fix') {
      return state.branch ? reply(200, { object: { sha: state.branch } }) : reply(404, { message: 'Not Found' });
    }
    if (key === `GET /compare/${BASE}...${state.branch}`) return reply(200, { total_commits: commits.length, commits, files });
    if (key === 'POST /git/refs') {
      state.staging = { name: data.ref, sha: data.sha };
      return reply(201, {});
    }
    if (key.startsWith('DELETE /git/refs/heads/ringosec/fix-staging-')) {
      state.staging = null;
      return reply(204);
    }
    if (key === 'commit') {
      const { input } = data.variables;
      assert.equal(`refs/heads/${input.branch.branchName}`, state.staging.name);
      assert.equal(input.expectedHeadOid, BASE);
      state.commit = input;
      state.staging.sha = NEW;
      return reply(200, { data: { createCommitOnBranch: { commit: { oid: NEW } } } });
    }
    if (key === 'updateRefs') {
      for (const u of data.variables.input.refUpdates) {
        const isFix = u.name === 'refs/heads/ringosec/fix';
        const current = isFix ? state.branch : state.staging?.sha;
        if (u.beforeOid !== (current ?? ZERO)) return reply(200, { errors: [{ message: 'reference moved' }] });
        const next = u.afterOid === ZERO ? null : u.afterOid;
        if (isFix) state.branch = next;
        else state.staging = next && { name: u.name, sha: next };
      }
      return reply(200, { data: { updateRefs: { clientMutationId: null } } });
    }
    if (key === 'POST /pulls' || key === 'PATCH /pulls/7') {
      state.prs.push({ key, ...data });
      return reply(key.startsWith('POST') ? 201 : 200, { number: 7, html_url: 'https://github.com/o/r/pull/7' });
    }
    return reply(500, { message: `unexpected ${key}` });
  };
  return { state, fetch };
}

const run = (server, over = {}) => openFixPr({
  planText: PLAN, planSha256: sha256(PLAN), index: '0', repo: 'o/r', base: 'main', baseSha: BASE,
  title: 'T', body: 'B', token: TOKEN, api: 'http://127.0.0.1:1', fetch: server.fetch, now: NOW, ...over,
});
const writes = (state) => state.calls.filter((c) => !c.key.startsWith('GET'));

async function refused(over, why) {
  const server = fake();
  const out = await run(server, over);
  assert.equal(out.result, 'refused');
  assert.match(out.reason, why);
  assert.equal(server.state.calls.length, 0);
}
const planWith = (files) => {
  const planText = JSON.stringify({ group: files, leaveOneOut: [] });
  return { planText, planSha256: sha256(planText) };
};

test('a bad hash is refused with no API call', async () => {
  await refused({ planSha256: sha256('other') }, /sha256/);
  await refused({ planSha256: undefined }, /sha256/);
  await refused({ planText: `${PLAN} ` }, /sha256/);
});

test('a bad index is refused with no API call', async () => {
  for (const index of ['2', '-1', '1.5', '01', '1e0', ' 1', '', 'x', '__proto__', null, undefined, ['1'], -1, 0.5]) {
    await refused({ index }, /index/);
  }
});

test('a bad path is refused with no API call, in any file set', async () => {
  const bad = ['../package.json', 'a/../package.json', '/package.json', 'a\\package.json', '.git/package.json',
    'a/.GIT/package.json', 'node_modules/x/package.json', './package.json', 'a//package.json', 'package.json/', 'index.js',
    'evil-package.json', '.github/workflows/x.yml', 'package.json\n', '__proto__', '',
    'npm-shrinkwrap.json', 'a/npm-shrinkwrap.json'];
  for (const path of bad) await refused(planWith(Object.fromEntries([[path, 'x']])), /path/);
  const planText = JSON.stringify({ group: GROUP, leaveOneOut: [{ files: { '../package.json': 'x' } }] });
  await refused({ planText, planSha256: sha256(planText) }, /path/);
});

test('a repository name that would change the API path is refused with no API call', async () => {
  for (const repo of ['o/..', 'o/.', 'o', '../r', 'o/r/x', 'o/r?x']) await refused({ repo }, /repository/);
});

test('a plan that is not the expected shape is refused', async () => {
  for (const planText of ['nope', 'null', '{}', '{"group":{},"leaveOneOut":[]}', '{"group":{"package.json":1},"leaveOneOut":[]}']) {
    await refused({ planText, planSha256: sha256(planText) }, /plan/);
  }
});

test('opens a new PR with a commit on a staging branch, then moves it to ringosec/fix', async () => {
  const server = fake();
  const out = await run(server);
  assert.deepEqual([out.result, out.number, out.url], ['opened', 7, 'https://github.com/o/r/pull/7']);
  const { state } = server;
  assert.equal(state.branch, NEW);
  assert.equal(state.staging, null);
  assert.equal(state.commit.message.headline, 'fix(deps): ringosec weekly upgrade');
  assert.equal(state.commit.branch.repositoryNameWithOwner, 'o/r');
  assert.deepEqual(state.commit.fileChanges.additions.map((a) => [a.path, Buffer.from(a.contents, 'base64').toString()]), Object.entries(GROUP));
  assert.deepEqual(state.prs, [{ key: 'POST /pulls', title: 'T', body: 'B', head: 'ringosec/fix', base: 'main' }]);
  assert.equal(state.calls.find((c) => c.key === 'GET /pulls').query.head, 'o:ringosec/fix');
});

test('the index picks a leave-one-out set', async () => {
  const server = fake();
  await run(server, { index: '1' });
  assert.deepEqual(server.state.commit.fileChanges.additions.map((a) => a.path), ['package-lock.json']);
});

test('updates an open PR that is old enough', async () => {
  const server = fake({ branch: HEAD, pulls: [openPr()], files: changed(ONE_OUT) });
  const out = await run(server);
  assert.equal(out.result, 'updated');
  assert.equal(server.state.branch, NEW);
  assert.equal(server.state.staging, null);
  assert.deepEqual(server.state.prs, [{ key: 'PATCH /pulls/7', title: 'T', body: 'B' }]);
});

test('the same files do nothing', async () => {
  const server = fake({ branch: HEAD, pulls: [openPr()], files: changed(GROUP) });
  const out = await run(server);
  assert.equal(out.result, 'unchanged');
  assert.match(out.reason, /same/);
  assert.equal(writes(server.state).length, 0);
});

test('a young PR that no longer merges is updated in place, and only then', async () => {
  const young = (over) => fake({ branch: HEAD, pulls: [openPr({ created_at: daysAgo(2) })], ...over });
  const early = (server) => stopsPr({ files: GROUP, repo: 'o/r', base: 'main', baseSha: BASE, token: TOKEN, api: 'http://127.0.0.1:1', fetch: server.fetch, now: NOW });

  const conflict = young({ mergeable: false });
  assert.equal(await early(conflict), undefined);
  assert.equal(writes(conflict.state).length, 0);
  const out = await run(conflict);
  assert.equal(out.result, 'updated');
  assert.equal(out.number, 7);
  assert.equal(conflict.state.branch, NEW);

  for (const mergeable of [true, null]) {
    const server = young({ mergeable });
    assert.equal((await early(server)).result, 'unchanged');
    assert.equal((await run(server)).result, 'unchanged');
    assert.equal(writes(server.state).length, 0);
  }

  const person = ours({ author: { login: 'someone', id: 1 }, committer: { login: 'someone' } });
  const theirs = young({ mergeable: false, commits: [person] });
  assert.equal((await early(theirs)).result, 'refused');
  assert.equal((await run(theirs)).result, 'refused');
  assert.equal(writes(theirs.state).length, 0);
});

test('a PR opened under 6 days ago is left alone; 6 days is old enough', async () => {
  const young = fake({ branch: HEAD, pulls: [openPr({ created_at: daysAgo(5.99) })] });
  const out = await run(young);
  assert.equal(out.result, 'unchanged');
  assert.match(out.reason, /6 days/);
  assert.equal(writes(young.state).length, 0);
  assert.equal((await run(fake({ branch: HEAD, pulls: [openPr({ created_at: daysAgo(6) })] }))).result, 'updated');
});

test('a branch with a commit that is not ours is never touched', async () => {
  const foreign = {
    'another author': ours({ author: { login: 'someone', id: 5 } }),
    'no linked author': ours({ author: null }),
    'unsigned, so the bot email could be faked': ours({ commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: false } } }),
    'pushed by git, not GitHub': ours({ committer: { login: 'github-actions[bot]' } }),
    'another workflow of the bot': ours({ commit: { message: 'style: format', verification: { verified: true } } }),
    'a merge commit': ours({ parents: [{ sha: BASE }, { sha: HEAD }] }),
  };
  for (const [name, commit] of Object.entries(foreign)) {
    for (const pulls of [[openPr()], []]) {
      const server = fake({ branch: HEAD, pulls, commits: [ours(), commit] });
      const out = await run(server);
      assert.equal(out.result, 'refused', name);
      assert.equal(writes(server.state).length, 0, name);
    }
  }
});

test('a PR into another base branch is not touched', async () => {
  const server = fake({ branch: HEAD, pulls: [openPr({ base: { ref: 'next' } })] });
  assert.equal((await run(server)).result, 'refused');
  assert.equal(writes(server.state).length, 0);
});

test('a leftover branch with only our commits and no PR is reused', async () => {
  const server = fake({ branch: HEAD });
  assert.equal((await run(server)).result, 'opened');
  assert.equal(server.state.branch, NEW);
});

test('a commit list we cannot read in full stops the run', async () => {
  const server = fake({ branch: HEAD });
  const fetch = async (url, init) => (url.includes('/compare/')
    ? new Response(JSON.stringify({ total_commits: 300, commits: [ours()], files: [] }))
    : server.fetch(url, init));
  await assert.rejects(run({ fetch }), /compare/);
  assert.equal(writes(server.state).length, 0);
});

test('an API error stops with a clear message and no token', async () => {
  const server = fake({ fail: { 'GET /pulls': [502, `bad gateway ${TOKEN}`] } });
  await assert.rejects(run(server), (e) => /GET .*pulls.*502.*bad gateway/.test(e.message) && !e.message.includes(TOKEN));
  assert.equal(writes(server.state).length, 0);
  await assert.rejects(run({ fetch: async () => { throw new Error(`reset ${TOKEN}`); } }), (e) => !e.message.includes(TOKEN));
  await assert.rejects(run({ fetch: async () => new Response('<html>') }), /GitHub/);
});

test('a failed commit removes the staging branch and leaves ringosec/fix', async () => {
  const server = fake({ branch: HEAD, pulls: [openPr()], fail: { commit: [500, 'boom'] } });
  await assert.rejects(run(server), /boom/);
  assert.equal(server.state.branch, HEAD);
  assert.equal(server.state.staging, null);
});

test('a push that arrives during the run is not overwritten', async () => {
  const server = fake({ branch: HEAD, pulls: [openPr()] });
  const fetch = async (url, init) => {
    const response = await server.fetch(url, init);
    if (init.body?.includes('createCommitOnBranch')) server.state.branch = 'd'.repeat(40);
    return response;
  };
  await assert.rejects(run({ fetch }), /reference moved/);
  assert.equal(server.state.branch, 'd'.repeat(40));
  assert.equal(server.state.staging, null);
});

test('when Actions may not open PRs, say which setting and leave no branch', async () => {
  const server = fake({ fail: { 'POST /pulls': [403, 'GitHub Actions is not permitted to create or approve pull requests.'] } });
  const workflow = readFileSync(new URL('../.github/workflows/fix.yml', import.meta.url), 'utf8');
  const days = workflow.match(/retention-days: (\d+)/)[1];
  await assert.rejects(run(server), ({ message }) => {
    assert.match(message, /Allow GitHub Actions to create and approve pull requests/);
    assert.match(message, /Re-run failed jobs/);
    assert.match(message, new RegExp(`within ${days} days`));
    return true;
  });
  assert.equal(server.state.branch, null);
});

test('an unclear answer to opening the PR keeps the branch, so a PR that did open is not closed', async () => {
  const server = fake({ fail: { 'POST /pulls': [502, 'bad gateway'] } });
  await assert.rejects(run(server), /502/);
  assert.equal(server.state.branch, NEW);
});

test('a failed body update puts the old commit back', async () => {
  const server = fake({ branch: HEAD, pulls: [openPr()], fail: { 'PATCH /pulls/7': [502, 'bad gateway'] } });
  await assert.rejects(run(server), /502/);
  assert.equal(server.state.branch, HEAD);
});

test('the commit has the same type as the title, since a squash merge can use either', async () => {
  const { state, fetch } = fake();
  await run({ fetch }, { title: 'chore(deps-dev): upgrade 1 package with known advisories' });
  assert.equal(state.commit.message.headline, 'chore(deps-dev): ringosec weekly upgrade');
});
