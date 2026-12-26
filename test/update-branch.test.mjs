// The open weekly PR after someone clicked "Update branch" on it: still ours, unless anything else changed. No network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { openFixPr } from '../src/fix/open.mjs';

const id = (c) => c.repeat(40);
const [BASE, OURS, MERGE, MERGE2, NEW] = ['b', 'a', 'd', 'e', 'c'].map(id);
const NOW = new Date('2026-12-21T06:17:00Z');
const sum = (algorithm, text) => createHash(algorithm).update(text).digest('hex');
const listed = (files) => Object.entries(files).map(([filename, text]) => ({ filename, status: 'modified', sha: sum('sha1', `blob ${Buffer.byteLength(text)}\0${text}`) }));

const signed = { verified: true };
const ourCommit = {
  sha: OURS, author: { login: 'github-actions[bot]', id: 41898282 }, committer: { login: 'web-flow' },
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: signed }, parents: [{ sha: id('0') }],
};
const update = (sha, first, over = {}) => ({
  sha, author: { login: 'owner', id: 1 }, committer: { login: 'web-flow' },
  commit: { message: "Merge branch 'main' into ringosec/fix", verification: signed }, parents: [{ sha: first }, { sha: id('1') }], ...over,
});
const OLD = { 'package.json': 'old\n', 'package-lock.json': 'old lock\n' };
const FILES = { 'package.json': 'new\n', 'package-lock.json': 'new lock\n' };

async function run(commits, { files = listed(OLD), ours = listed(OLD), fail = false } = {}) {
  const head = commits.at(-1).sha, calls = [];
  const fetch = async (url, { method = 'GET', body }) => {
    const path = new URL(url).pathname.replace('/repos/o/r', '') || '/';
    calls.push(`${method} ${path}`);
    const reply = (value, status = 200) => new Response(JSON.stringify(value), { status });
    if (path === '/graphql') {
      return reply({ data: JSON.parse(body).query.includes('createCommitOnBranch') ? { createCommitOnBranch: { commit: { oid: NEW } } } : { updateRefs: {} } });
    }
    if (method !== 'GET') return reply({ number: 7, html_url: 'u' });
    if (path === '/') return reply({ node_id: 'R' });
    if (path === '/pulls') return reply([{ number: 7, html_url: 'u', created_at: '2026-12-01T00:00:00Z', base: { ref: 'main' }, head: { sha: head, repo: { full_name: 'o/r' } } }]);
    if (path === '/git/ref/heads/ringosec/fix') return reply({ object: { sha: head } });
    if (path === `/compare/${BASE}...${head}`) return reply({ total_commits: commits.length, commits, files });
    if (path === `/commits/${OURS}` && !fail) return reply({ sha: OURS, files: ours });
    return reply({ message: 'no' }, 500);
  };
  const planText = JSON.stringify({ group: FILES, leaveOneOut: [] });
  const out = await openFixPr({
    planText, planSha256: sum('sha256', planText), index: '0', repo: 'o/r', base: 'main', baseSha: BASE,
    title: 'T', body: 'B', token: 't', api: 'http://127.0.0.1:1', fetch, now: NOW,
  });
  return { ...out, calls };
}
const refused = async (commits, over) => {
  const out = await run(commits, over);
  assert.equal(out.result, 'refused');
  assert.match(out.reason, /has a commit that is not ours/);
  assert.ok(out.calls.every((c) => c.startsWith('GET ')), 'nothing was written');
};
const once = update(MERGE, OURS);

test('one or two "Update branch" merges: the PR is updated, with one extra call', async () => {
  for (const commits of [[ourCommit, once], [ourCommit, once, update(MERGE2, MERGE)]]) {
    const out = await run(commits);
    assert.equal(out.result, 'updated', out.reason);
    assert.equal(out.calls.filter((c) => c.startsWith('GET /commits/')).length, 1);
  }
});

test('only our commits: no extra call', async () => {
  const out = await run([ourCommit]);
  assert.equal(out.result, 'updated');
  assert.ok(!out.calls.some((c) => c.startsWith('GET /commits/')));
});

test('a merge that changed one of our files, dropped it or touched another file is refused', async () => {
  await refused([ourCommit, once], { files: listed({ ...OLD, 'package-lock.json': 'edited\n' }) });
  await refused([ourCommit, once], { files: listed({ 'package-lock.json': OLD['package-lock.json'] }) });
  await refused([ourCommit, once], { files: listed({ ...OLD, 'index.js': 'x\n' }) });
  await refused([ourCommit, once], { files: [], ours: [] });
});

test('a second parent that is not on the base is refused', async () => {
  const other = { ...ourCommit, sha: id('1'), author: { login: 'owner', id: 1 } };
  await refused([ourCommit, other, once]);
  // Even when that commit looks like ours.
  await refused([ourCommit, { ...ourCommit, sha: id('1') }, once]);
});

test('an unsigned merge, one made elsewhere and a normal commit are refused', async () => {
  await refused([ourCommit, update(MERGE, OURS, { commit: { message: 'm', verification: { verified: false } } })]);
  await refused([ourCommit, update(MERGE, OURS, { committer: { login: 'owner' } })]);
  await refused([ourCommit, update(MERGE, OURS, { parents: [{ sha: OURS }] })]);
  await refused([ourCommit, update(MERGE, id('9'))]);
});

test('no answer about our own commit: refused', () => refused([ourCommit, once], { fail: true }));
