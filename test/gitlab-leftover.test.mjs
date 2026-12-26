// After a merge the GitLab branch can stay behind with a commit we did not sign. The next weekly merge request
// must still open, but only when that exact commit is what was merged. A fake GitLab API and a real bare repo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openFixMr } from '../src/fix/gitlab.mjs';

const planText = JSON.stringify({ group: { 'package-lock.json': 'lock\n' }, leaveOneOut: [] });
const temp = mkdtempSync(join(tmpdir(), 'ringosec-gitlab-leftover-'));
const servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  rmSync(temp, { recursive: true, force: true });
});

const ID = { GIT_AUTHOR_NAME: 'P', GIT_AUTHOR_EMAIL: 'p@example.com', GIT_COMMITTER_NAME: 'P', GIT_COMMITTER_EMAIL: 'p@example.com' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...ID }, stdio: 'pipe' }).trim();

const push = (root, text, ref) => {
  const work = join(root, 'work');
  writeFileSync(join(work, 'package-lock.json'), text);
  git(work, 'add', '.');
  git(work, 'commit', '-qm', text.trim());
  git(work, 'push', '-qf', join(root, 'remote.git'), `HEAD:refs/heads/${ref}`);
  return git(work, 'rev-parse', 'HEAD');
};

// Made once and copied for each case, to start fewer git processes: ringosec/fix holds a person's commit.
const made = join(temp, 'made');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(made, 'remote.git')]);
execFileSync('git', ['init', '-q', '-b', 'main', join(made, 'work')]);
const baseSha = push(made, 'base\n', 'main');
const head = push(made, 'edited by a person\n', 'ringosec/fix');
const later = push(made, 'later\n', 'later');

// `during` runs between our check and our write, inside the fake API: starting git there can outlast the API timeout.
async function run(list, during = () => {}) {
  const root = mkdtempSync(join(temp, 'p-'));
  cpSync(made, root, { recursive: true });
  const bare = join(root, 'remote.git'), calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const key = `${req.method} ${url.pathname.replace('/projects/42', '')}`;
    calls.push(key);
    req.resume();
    const reply = (status, value) => res.writeHead(status).end(JSON.stringify(value));
    if (key === 'GET /merge_requests') {
      assert.equal(url.searchParams.get('source_branch'), 'ringosec/fix');
      return reply(200, list.filter((m) => m.state === url.searchParams.get('state')));
    }
    if (key === 'GET /user') { during(bare); return reply(200, { name: 'bot' }); }
    if (key === 'POST /merge_requests') return reply(201, { iid: 8, web_url: 'https://gitlab.example.com/8' });
    return reply(404, { message: `unexpected ${key}` });
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  servers.push(server);
  const out = await openFixMr({
    planText, planSha256: createHash('sha256').update(planText).digest('hex'), index: '0',
    api: `http://127.0.0.1:${server.address().port}`, projectId: '42', remote: bare, base: 'main', baseSha,
    title: 'T', body: 'B', token: 'glpat_test_value_not_real', now: new Date('2026-12-21T06:17:00Z'),
  });
  return { ...out, bare, calls, branch: git(bare, 'rev-parse', 'ringosec/fix') };
}

const merged = (sha, over = {}) => ({
  iid: 7, state: 'merged', sha, target_branch: 'main', source_project_id: 42, created_at: '2026-12-10T10:00:00Z', ...over,
});

test('an edited merge request that was merged does not stop the next one', async () => {
  const out = await run([merged(head)]);
  assert.equal(out.result, 'opened', out.reason);
  assert.equal(git(out.bare, 'rev-parse', 'ringosec/fix^'), baseSha);
  assert.equal(git(out.bare, 'show', 'ringosec/fix:package-lock.json'), 'lock');
});

for (const [name, list] of Object.entries({
  'no merge request at all': [],
  'the merge request is open': [merged(head, { state: 'opened' })],
  'an older one was merged but a new one is open': [merged(head), merged(head, { iid: 8, state: 'opened' })],
  'closed without a merge': [merged(head, { state: 'closed' })],
  'a commit was added after the merge': [merged('d'.repeat(40))],
  'the merge request has no commit id': [merged(undefined)],
  'merged from a fork': [merged(head, { source_project_id: 99 })],
  'merged from a deleted fork': [merged(head, { source_project_id: null })],
  'merged into another branch': [merged(head, { target_branch: 'next' })],
})) {
  test(`someone else's commit is not touched: ${name}`, async () => {
    const out = await run(list);
    assert.equal(out.result, 'refused');
    assert.match(out.reason, /not ours/);
    assert.equal(out.branch, head);
    assert.ok(out.calls.every((c) => c === 'GET /merge_requests'));
  });
}

test('a push between the check and the write is not lost', async () => {
  const out = await run([merged(head)], (bare) => writeFileSync(join(bare, 'refs/heads/ringosec/fix'), `${later}\n`));
  assert.equal(out.result, 'refused');
  assert.match(out.reason, /moved/);
  assert.equal(out.branch, later);
  assert.ok(!out.calls.includes('POST /merge_requests'));
});
