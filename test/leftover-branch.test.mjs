// After a merge the branch can stay behind with someone else's commit on it. The next weekly PR must still open,
// but only when that exact commit is what was merged.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { openFixPr } from '../src/fix/open.mjs';

const BASE = 'b'.repeat(40), HEAD = 'a'.repeat(40), NEW = 'c'.repeat(40), LATER = 'd'.repeat(40);
const NOW = new Date('2026-12-21T06:17:00Z');
const planText = JSON.stringify({ group: { 'package-lock.json': 'lock\n' }, leaveOneOut: [] });
const commit = (login, id, parents) => ({
  author: { login, id }, committer: { login: 'web-flow' }, parents,
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } },
});
const COMMITS = [commit('github-actions[bot]', 41898282, [{}]), commit('someone', 5, [{}, {}])];
const pull = (over = {}) => ({
  number: 7, state: 'closed', merged_at: '2026-12-15T10:00:00Z', created_at: '2026-12-10T10:00:00Z',
  base: { ref: 'main' }, head: { sha: HEAD, repo: { full_name: 'o/r' } }, ...over,
});

// A fake GitHub with a branch that holds our commit and someone's merge commit. `pushed` arrives mid-run.
async function run(pulls, { branch = HEAD, pushed } = {}) {
  const state = { branch, writes: 0, opened: 0 };
  const fetch = async (url, { method = 'GET', body }) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/repos/o/r', '') || '/';
    const reply = (value, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status });
    if (method !== 'GET') state.writes += 1;
    if (path === '/') return reply({ node_id: 'R_1' });
    if (path === '/pulls' && method === 'GET') {
      assert.equal(searchParams.get('head'), 'o:ringosec/fix');
      return reply(pulls.filter((p) => p.state === searchParams.get('state')));
    }
    if (path === '/git/ref/heads/ringosec/fix') return reply({ object: { sha: state.branch } });
    if (path.startsWith('/compare/')) return reply({ total_commits: 2, commits: COMMITS, files: [] });
    if (path === '/pulls') {
      state.opened += 1;
      return reply({ number: 8, html_url: 'https://github.com/o/r/pull/8' }, 201);
    }
    if (path !== '/graphql') return reply({}, method === 'DELETE' ? 204 : 201);
    if (body.includes('createCommitOnBranch')) {
      if (pushed) state.branch = pushed;
      return reply({ data: { createCommitOnBranch: { commit: { oid: NEW } } } });
    }
    const [fix] = JSON.parse(body).variables.input.refUpdates;
    if (fix.beforeOid !== state.branch) return reply({ errors: [{ message: 'reference moved' }] });
    state.branch = fix.afterOid;
    return reply({ data: { updateRefs: {} } });
  };
  const out = await openFixPr({
    planText, planSha256: createHash('sha256').update(planText).digest('hex'), index: 0, repo: 'o/r', base: 'main',
    baseSha: BASE, title: 'T', body: 'B', token: 'x', api: 'http://127.0.0.1:1', fetch, now: NOW,
  }).catch((error) => ({ result: 'failed', reason: error.message }));
  return { ...out, state };
}

test('an edited PR that was merged does not stop the next one', async () => {
  const out = await run([pull()]);
  assert.equal(out.result, 'opened', out.reason);
  assert.equal(out.state.branch, NEW);
  assert.equal(out.state.opened, 1);
});

test('someone else\'s commit is still never touched in any other case', async () => {
  const cases = {
    'no PR at all': [[]],
    'the PR is open': [[pull({ state: 'open', merged_at: null })]],
    'an older one was merged but a new one is open': [[pull(), pull({ number: 8, state: 'open', merged_at: null })]],
    'closed without a merge': [[pull({ merged_at: null })]],
    'a commit was added after the merge': [[pull()], { branch: LATER }],
    'merged from a fork': [[pull({ head: { sha: HEAD, repo: { full_name: 'x/r' } } })]],
    'merged from a deleted fork': [[pull({ head: { sha: HEAD, repo: null } })]],
    'merged into another branch': [[pull({ base: { ref: 'next' } })]],
  };
  for (const [name, args] of Object.entries(cases)) {
    const out = await run(...args);
    assert.equal(out.result, 'refused', name);
    assert.equal(out.state.writes, 0, name);
  }
});

test('a push between the check and the update is not lost', async () => {
  const out = await run([pull()], { pushed: LATER });
  assert.match(out.reason, /reference moved/);
  assert.equal(out.state.branch, LATER);
  assert.equal(out.state.opened, 0);
});
