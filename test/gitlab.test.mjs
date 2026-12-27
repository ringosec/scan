// The GitLab weekly fix against a fake GitLab API on localhost and a real bare repo as the git remote.
// No network, no GitLab.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prBody } from '../src/fix/body.mjs';
import { openFixMr } from '../src/fix/gitlab.mjs';

const script = fileURLToPath(new URL('../src/fix/gitlab.mjs', import.meta.url));
const TOKEN = 'glpat_test_value_not_real';
const NOW = new Date('2026-12-21T06:17:00Z');
const daysAgo = (n) => new Date(NOW - n * 86_400_000).toISOString();
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const GROUP = { 'package.json': '{"a":"é"}\n', 'package-lock.json': 'lock-all\n' };
const planOf = (group) => JSON.stringify({ upgrades: [], listed: [], warnings: [], group, leaveOneOut: [] });
const PLAN = planOf(GROUP);

const temp = mkdtempSync(join(tmpdir(), 'ringosec-gitlab-test-'));
const servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  rmSync(temp, { recursive: true, force: true });
});

const ID = { GIT_AUTHOR_NAME: 'P', GIT_AUTHOR_EMAIL: 'p@example.com', GIT_COMMITTER_NAME: 'P', GIT_COMMITTER_EMAIL: 'p@example.com' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...ID } }).trim();

// A project: a bare "server" repo with one commit on main, and a person's clone of it.
// Made with git once, then copied for each test: starting git is the slow part on a busy machine.
const template = join(temp, 'template');
const BASE = (() => {
  const bare = join(template, 'remote.git'), work = join(template, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  // No background housekeeping: it starts more git processes and changes nothing a test looks at.
  for (const dir of [bare, work]) writeFileSync(join(dir, dir === bare ? 'config' : '.git/config'), '[maintenance]\n\tauto = false\n[receive]\n\tautogc = false\n', { flag: 'a' });
  writeFileSync(join(work, 'package.json'), '{}\n');
  writeFileSync(join(work, 'package-lock.json'), 'old\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', bare, 'main');
  return git(work, 'rev-parse', 'main');
})();
function project() {
  const root = mkdtempSync(join(temp, 'p-'));
  cpSync(template, root, { recursive: true });
  const bare = join(root, 'remote.git'), work = join(root, 'work');
  const branch = () => git(bare, 'for-each-ref', '--format=%(objectname)', 'refs/heads/ringosec/fix') || null;
  const person = (file = 'mine.txt') => {
    if (branch()) { git(work, 'fetch', '-q', bare, 'ringosec/fix'); git(work, 'checkout', '-q', '--detach', 'FETCH_HEAD'); }
    writeFileSync(join(work, file), `${Math.random()}\n`);
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'fix(deps): ringosec weekly upgrade');
    git(work, 'push', '-qf', bare, 'HEAD:refs/heads/ringosec/fix');
    return branch();
  };
  return { root, bare, work, branch, person, base: BASE };
}

// A fake GitLab API for project 42. `state.mrs` are the merge requests; `fail` maps "METHOD path" to [status, message].
async function gitlab({ mrs = [], fail = {}, artifact, jobs, dropIdle = false, onCall = () => {} } = {}) {
  const state = { mrs, calls: [] };
  const server = createServer(async (req, res) => {
    if (dropIdle) res.on('finish', () => setTimeout(() => req.socket.destroy(), 20));
    let body = '';
    for await (const c of req) body += c;
    const url = new URL(req.url, 'http://x');
    const path = url.pathname.replace('/api/v4', '').replace('/projects/42', '');
    const key = `${req.method} ${path}`;
    state.calls.push({ key, query: Object.fromEntries(url.searchParams), data: body ? JSON.parse(body) : undefined, headers: req.headers });
    onCall(key);
    const reply = (status, value) => res.writeHead(status).end(JSON.stringify(value));
    const failed = Object.entries(fail).find(([k]) => key.startsWith(k))?.[1];
    if (failed) return reply(failed[0], { message: failed[1] });
    if (key === 'GET /merge_requests') {
      return reply(200, state.mrs.filter((m) => m.state === url.searchParams.get('state')));
    }
    if (key === 'GET /user') return reply(200, { name: 'ringosec bot', email: 'bot@noreply.example.com' });
    if (key === 'POST /merge_requests' || key === 'PUT /merge_requests/7') {
      return reply(req.method === 'POST' ? 201 : 200, { iid: 7, web_url: 'https://gitlab.example.com/g/sub/r/-/merge_requests/7' });
    }
    if (key === 'GET /pipelines/9/jobs') return reply(200, jobs ?? [{ id: 5, name: 'ringosec-try', status: 'success' }]);
    if (key === 'GET /jobs/5/artifacts/ringosec-try/output' && artifact !== undefined) return res.end(artifact);
    return reply(404, { message: `unexpected ${key}` });
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  servers.push(server);
  return { state, api: `http://127.0.0.1:${server.address().port}/api/v4` };
}
const mr = (over = {}) => ({
  iid: 7, web_url: 'https://gitlab.example.com/g/sub/r/-/merge_requests/7', state: 'opened', created_at: daysAgo(10),
  target_branch: 'main', source_project_id: 42, ...over,
});
const writes = (state) => state.calls.filter((c) => !c.key.startsWith('GET'));

const run = (repo, server, over = {}) => openFixMr({
  planText: PLAN, planSha256: sha256(PLAN), index: '0', api: server.api, projectId: '42', remote: repo.bare,
  base: 'main', baseSha: repo.base, title: 'T', body: 'B', token: TOKEN, now: NOW, ...over,
});

test('a plan that fails a check is refused with no API call and no branch', async () => {
  const repo = project(), server = await gitlab();
  for (const [over, why] of [
    [{ planSha256: sha256('other') }, /sha256/],
    [{ index: '1' }, /index/],
    [{ planText: planOf({ '.gitlab-ci.yml': 'x' }), planSha256: sha256(planOf({ '.gitlab-ci.yml': 'x' })) }, /path/],
  ]) {
    const out = await run(repo, server, over);
    assert.equal(out.result, 'refused');
    assert.match(out.reason, why);
  }
  assert.equal(server.state.calls.length, 0);
  assert.equal(repo.branch(), null);
});

test('opens one merge request with exactly the planned files on top of the base commit', async () => {
  const repo = project(), server = await gitlab();
  const out = await run(repo, server);
  assert.deepEqual([out.result, out.number, out.url], ['opened', 7, 'https://gitlab.example.com/g/sub/r/-/merge_requests/7']);
  const head = repo.branch();
  assert.equal(git(repo.bare, 'rev-parse', `${head}^`), repo.base);
  assert.equal(git(repo.bare, 'show', `${head}:package.json`), '{"a":"é"}');
  assert.deepEqual(git(repo.bare, 'diff', '--name-only', repo.base, head).split('\n'), ['package-lock.json', 'package.json']);
  assert.equal(git(repo.bare, 'log', '-1', '--format=%ae', head), 'bot@noreply.example.com');
  assert.deepEqual(writes(server.state).map((c) => [c.key, c.data.source_branch, c.data.target_branch]),
    [['POST /merge_requests', 'ringosec/fix', 'main']]);
  assert.ok(server.state.calls.every((c) => c.headers['private-token'] === TOKEN));
  assert.ok(!git(repo.bare, 'log', '-1', '--format=%B', head).includes(TOKEN));
});

test('a commit a person pushed to the branch is never overwritten', async () => {
  const repo = project(), server = await gitlab();
  const theirs = repo.person();
  const out = await run(repo, server);
  assert.equal(out.result, 'refused');
  assert.match(out.reason, /not ours/);
  assert.equal(repo.branch(), theirs);
  assert.deepEqual(writes(server.state), []);
});

test('a commit a person added on top of ours, or an amended copy of ours, is not ours', async () => {
  const repo = project();
  await run(repo, await gitlab());
  const ours = repo.branch();
  const top = repo.person();
  const server = await gitlab({ mrs: [mr()] });
  assert.equal((await run(repo, server)).result, 'refused');
  assert.equal(repo.branch(), top);
  // Amend ours: the message (and our signature) stays, the content does not.
  git(repo.work, 'fetch', '-q', repo.bare, 'ringosec/fix');
  git(repo.work, 'checkout', '-qf', '--detach', ours);
  writeFileSync(join(repo.work, 'package-lock.json'), 'edited by a person\n');
  git(repo.work, 'add', '.');
  git(repo.work, 'commit', '-q', '--amend', '--no-edit');
  git(repo.work, 'push', '-qf', repo.bare, 'HEAD:refs/heads/ringosec/fix');
  const amended = repo.branch();
  assert.equal((await run(repo, server)).result, 'refused');
  assert.equal(repo.branch(), amended);
});

test('a push that lands between our check and our write survives', async () => {
  const repo = project();
  let theirs;
  const server = await gitlab({ onCall: (key) => { if (key === 'GET /user') theirs = repo.person(); } });
  const out = await run(repo, server);
  assert.equal(out.result, 'refused');
  assert.match(out.reason, /moved/);
  assert.equal(repo.branch(), theirs);
  assert.deepEqual(writes(server.state), []);
});

test('an open merge request is left alone with the same files, or under 6 days old, then updated', async () => {
  const repo = project();
  await run(repo, await gitlab());
  const first = repo.branch();
  const next = planOf({ ...GROUP, 'package-lock.json': 'lock-next\n' });
  const changed = { planText: next, planSha256: sha256(next) };
  assert.match((await run(repo, await gitlab({ mrs: [mr()] }))).reason, /same files/);
  assert.match((await run(repo, await gitlab({ mrs: [mr({ created_at: daysAgo(5) })] }), changed)).reason, /under 6 days/);
  assert.equal(repo.branch(), first);
  const server = await gitlab({ mrs: [mr()] });
  assert.equal((await run(repo, server, changed)).result, 'updated');
  assert.equal(git(repo.bare, 'show', `${repo.branch()}:package-lock.json`), 'lock-next');
  assert.equal(git(repo.bare, 'rev-parse', `${repo.branch()}^`), repo.base);
  assert.deepEqual(writes(server.state).map((c) => c.key), ['PUT /merge_requests/7']);
});

test('a second merge request is never opened beside one that targets another branch', async () => {
  const repo = project(), server = await gitlab({ mrs: [mr({ target_branch: 'release' })] });
  const out = await run(repo, server);
  assert.equal(out.result, 'refused');
  assert.match(out.reason, /another target branch/);
  assert.equal(repo.branch(), null);
});

test('a refused merge request puts the branch back, and the error has no token', async () => {
  const repo = project(), server = await gitlab({ fail: { 'POST /merge_requests': [403, `403 Forbidden ${TOKEN}`] } });
  await assert.rejects(run(repo, server), (error) => /403/.test(error.message) && !error.message.includes(TOKEN));
  assert.equal(repo.branch(), null);
});

// The script as the CI jobs run it. git reaches the bare repo through `insteadOf`.
function env(repo, server, over = {}) {
  const config = join(repo.root, 'gitconfig');
  writeFileSync(config, `[url "${repo.bare}"]\n\tinsteadOf = https://gitlab.example.com/g/sub/r.git\n`);
  return {
    PATH: process.env.PATH, HOME: repo.root, GIT_CONFIG_GLOBAL: config,
    CI_API_V4_URL: server.api, CI_PROJECT_ID: '42', CI_PROJECT_URL: 'https://gitlab.example.com/g/sub/r',
    CI_PIPELINE_ID: '9', CI_COMMIT_SHA: repo.base, CI_COMMIT_BRANCH: 'main', CI_PROJECT_DIR: repo.work,
    CI_JOB_URL: 'https://gitlab.example.com/g/sub/r/-/jobs/11', CI_JOB_TOKEN: 'job_token_not_real',
    ...over,
  };
}
const cli = (args, cwd, vars) => new Promise((done) => {
  const child = spawn(process.execPath, [script, ...args], { cwd, env: vars, timeout: 60_000 });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (status) => done({ status, out }));
});
function planned(repo, text = PLAN) {
  const dir = join(repo.root, 'job');
  mkdirSync(join(dir, 'ringosec-plan'), { recursive: true });
  writeFileSync(join(dir, 'ringosec-plan/plan.json'), text);
  writeFileSync(join(dir, 'ringosec-plan/plan.sha256'), sha256(text));
  return dir;
}
const result = `result=green\nindex=0\nbase-exit=0\nexit=0\nnode=v24.0.0\nlog<<END\nall pass ${TOKEN}\nEND\n`;

test('open step: a dry run unless told "false", with links from CI_PROJECT_URL and the token masked', async () => {
  for (const flag of [undefined, 'true', 'False', '']) {
    const repo = project(), server = await gitlab({ artifact: result });
    const vars = env(repo, server, { RINGOSEC_TOKEN: TOKEN, ...(flag === undefined ? {} : { RINGOSEC_DRY_RUN: flag }) });
    const r = await cli(['open'], planned(repo), vars);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /dry run, nothing is opened/);
    assert.match(r.out, /\[Job log\]\(https:\/\/gitlab\.example\.com\/g\/sub\/r\/-\/jobs\/11\)/);
    assert.ok(!r.out.includes(TOKEN), r.out);
    assert.deepEqual(writes(server.state), []);
    assert.equal(repo.branch(), null);
  }
});

test('open step: the commands to check it run in the project folder of the plan', async () => {
  const repo = project(), server = await gitlab({ artifact: result });
  const plan = JSON.parse(PLAN);
  plan.group = Object.fromEntries(Object.entries(plan.group).map(([path, text]) => [`web/${path}`, text]));
  const r = await cli(['open'], planned(repo, JSON.stringify(plan)), env(repo, server, { RINGOSEC_TOKEN: TOKEN }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^cd web$/m);
});

test('open step: with "false" it opens the merge request from the test job\'s result', async () => {
  const repo = project(), server = await gitlab({ artifact: result });
  const r = await cli(['open'], planned(repo), env(repo, server, { RINGOSEC_TOKEN: TOKEN, RINGOSEC_DRY_RUN: 'false' }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ringosec: opened/);
  assert.ok(repo.branch());
  const [made] = writes(server.state);
  assert.match(made.data.title, /^fix\(deps\): upgrade 0 packages/);
  assert.ok(!made.data.description.includes('Approve workflows'));
});

test('open step: test output cannot run a GitLab quick action such as /merge', async () => {
  const repo = project();
  const server = await gitlab({ artifact: result.replace('all pass', '```\n/merge\n/assign @someone\nall pass') });
  const r = await cli(['open'], planned(repo), env(repo, server, { RINGOSEC_TOKEN: TOKEN, RINGOSEC_DRY_RUN: 'false' }));
  assert.equal(r.status, 0, r.out);
  const { description } = writes(server.state)[0].data;
  assert.match(description, /\/merge/);
  assert.doesNotMatch(description, /^\s*\//m);
});

test('open step: a server that closes idle connections while git runs does not break the next call', async () => {
  const repo = project(), server = await gitlab({ artifact: result, dropIdle: true });
  const r = await cli(['open'], planned(repo), env(repo, server, { RINGOSEC_TOKEN: TOKEN, RINGOSEC_DRY_RUN: 'false' }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ringosec: opened/);
});

test('open step: nothing is written unless the test job says green with a set the plan has', async () => {
  for (const [artifact, status, said] of [
    ['result=none\nindex=\nreason=no PR: the tests fail\n', 0, /no merge request/],
    ['result=green\nindex=3\n', 1, /index|RINGOSEC|file set/i],
    [undefined, 1, /404/],
  ]) {
    const repo = project(), server = await gitlab({ artifact });
    const r = await cli(['open'], planned(repo), env(repo, server, { RINGOSEC_TOKEN: TOKEN, RINGOSEC_DRY_RUN: 'false' }));
    assert.equal(r.status, status, r.out);
    assert.match(r.out, said);
    assert.equal(repo.branch(), null);
  }
});

test('open step: a plan that does not match its sha256 is not used', async () => {
  const repo = project(), server = await gitlab({ artifact: result });
  const dir = planned(repo);
  writeFileSync(join(dir, 'ringosec-plan/plan.json'), planOf({ 'package.json': 'evil' }));
  const r = await cli(['open'], dir, env(repo, server, { RINGOSEC_TOKEN: TOKEN, RINGOSEC_DRY_RUN: 'false' }));
  assert.equal(r.status, 1);
  assert.match(r.out, /sha256/);
  assert.equal(repo.branch(), null);
});

test('plan step: reads closed merge requests with the job token and leaves an empty hash when there is nothing', async () => {
  const repo = project(), server = await gitlab({ mrs: [mr({ state: 'closed', description: '<!-- ringosec a@1.0.1 -->' })] });
  writeFileSync(join(repo.work, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
  const r = await cli(['plan'], repo.work, env(repo, server));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /no merge request: no known advisories/);
  assert.equal(readFileSync(join(repo.work, 'ringosec-plan/plan.sha256'), 'utf8'), '');
  assert.ok(!existsSync(join(repo.work, 'ringosec-plan/plan.json')));
  const [list] = server.state.calls;
  assert.deepEqual([list.key, list.query.state, list.query.source_branch], ['GET /merge_requests', 'closed', 'ringosec/fix']);
  assert.equal(list.headers['job-token'], 'job_token_not_real');
});

test('the body links to the GitLab project, and the GitHub body is unchanged', () => {
  const selection = { upgrades: [{ name: 'a', from: ['1.0.0'], to: '1.0.1', verdict: 'reachable', why: 'w', advisories: [
    { id: 'GHSA-a', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'reachable', why: 'w', file: 'src/x.js', line: 3 }] }],
  listed: [], warnings: [] };
  const projectUrl = 'https://git.corp.example:8443/scm/g/sub/r';
  const { body } = prBody(selection, { projectUrl, baseSha: 'b'.repeat(40), runUrl: `${projectUrl}/-/jobs/11` });
  assert.ok(body.includes(`(${projectUrl}/-/blob/${'b'.repeat(40)}/src/x.js#L3)`), body);
  assert.ok(body.includes(`[Job log](${projectUrl}/-/jobs/11)`), body);
  assert.doesNotMatch(body, /github\.com|Approve workflows/);
  assert.match(prBody(selection, { repo: 'o/r', baseSha: 'b'.repeat(40) }).body, /github\.com\/o\/r\/blob[\s\S]*Approve workflows to run/);
});

test('the GitLab body never says pull request, and package text stays inside code', () => {
  const NASTY = 'x` @octocat #12 !7 [a](http://evil.example)\n/merge';
  const reasons = ['closed', 'other-major', 'cap'];
  const selection = { upgrades: [], warnings: [], listed: reasons.map((reason) => ({ name: NASTY, reason, verdict: 'unsure', why: NASTY })) };
  const { body } = prBody(selection, { projectUrl: 'https://gitlab.example.com/g/r', log: NASTY });
  assert.doesNotMatch(body, /pull request|\bPR\b/i);
  assert.equal(body.match(/merge request/g).length, 5);
  // GitLab makes no mention, reference or link inside code (ignore_ancestor_query in its reference_filter.rb).
  const outside = body.replace(/^(`{3,})[\s\S]*?^\1$/gm, '').replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '');
  assert.doesNotMatch(outside, /@|#\d|!\d|evil/);
  assert.match(prBody(selection, { repo: 'o/r' }).body, /## Not in this PR\n[\s\S]*for one pull request/);
});

test('docs/weekly-fix.md: the GitLab example uses inputs the template has, and says what is not proven', () => {
  const readme = readFileSync(new URL('../docs/weekly-fix.md', import.meta.url), 'utf8');
  const section = /\n### GitLab\n([\s\S]*?)\n##+ /.exec(readme)[1];
  assert.match(section, /not yet run on a real GitLab project/i);
  assert.match(section, /ringosec-open/);
  const used = [...section.matchAll(/^ {6}([a-z-]+):/gm)].map((m) => m[1]);
  assert.ok(used.includes('ref') && used.includes('dry-run'), used.join());
  for (const name of used) assert.match(yaml(), new RegExp(`^ {4}${name}:`, 'm'));
});

// The template, read as text (no YAML parser here).
const yaml = () => readFileSync(new URL('../templates/gitlab-fix.yml', import.meta.url), 'utf8').replace(/^\s*#.*\n/gm, '');
const job = (name) => new RegExp(`^${name}:\\n((?:[ \\t].*\\n|\\n)+)`, 'm').exec(yaml())[1];

test('template: only the open job can get the write token, and it takes no file or variable from the test job', () => {
  const [plan, attempt, open] = ['ringosec-plan', 'ringosec-try', 'ringosec-open'].map(job);
  assert.match(open, /^ {2}environment:\n {4}name: ringosec-open$/m);
  assert.doesNotMatch(attempt, /environment:/);
  assert.doesNotMatch(plan, /ringosec-open/);
  assert.match(open, /- job: ringosec-try\n {6}artifacts: false/);
  assert.match(open, /GIT_STRATEGY: none/);
  assert.match(yaml(), /inherit:\n {4}default: false/);
  for (const hook of ['before_script: []', 'after_script: []', 'cache: []', 'services: []']) assert.ok(yaml().includes(hook), hook);
  assert.match(yaml(), /dry-run:\n {6}type: boolean\n {6}default: true/);
  assert.match(yaml(), /ref:\n {6}regex: \^\[0-9a-f\]\{40\}\$/);
  assert.doesNotMatch(yaml(), /glpat-|PRIVATE-TOKEN/);
});

test('template: the test job stops before any package runs if the token reaches it', () => {
  const guard = /- '(\[ -z "\$\{RINGOSEC_TOKEN:-\}" \][^\n]*)'\n/.exec(job('ringosec-try'))?.[1].replaceAll("''", "'");
  assert.ok(guard);
  assert.ok(job('ringosec-try').indexOf('RINGOSEC_TOKEN') < job('ringosec-try').indexOf('try.sh'));
  assert.equal(spawnSync('bash', ['-ec', guard], { env: { RINGOSEC_TOKEN: 'x' } }).status, 1);
  assert.equal(spawnSync('bash', ['-ec', guard], { env: {} }).status, 0);
});

// The plan job as the template runs it, with the GitLab API, OSV and the npm registry faked on one local server.
// `bad` are installed packages with a malware report and no fixed version; `good` has a fixed version.
async function planJob(bad, { good = false } = {}) {
  const root = mkdtempSync(join(temp, 'plan-'));
  const installed = [...bad.map((name) => [name, '6.6.6']), ...(good ? [['good', '1.0.0']] : [])];
  let base;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const path = req.url.split('?')[0];
    const reply = (value) => res.end(JSON.stringify(value));
    if (path.endsWith('/merge_requests')) return reply([]);
    if (path.endsWith('/querybatch')) {
      return reply({ results: JSON.parse(body).queries.map((q) => {
        const at = bad.indexOf(q.package.name);
        if (at >= 0) return { vulns: [{ id: `MAL-2026-${at}` }] };
        return q.package.name === 'good' && q.version === '1.0.0' ? { vulns: [{ id: 'GHSA-good' }] } : {};
      }) });
    }
    if (path.includes('/vulns/')) {
      const id = path.split('/').at(-1);
      if (id === 'GHSA-good') {
        return reply({ id, summary: 's', database_specific: { severity: 'HIGH' }, affected: [{ package: { ecosystem: 'npm', name: 'good' },
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }] });
      }
      return reply({ id, summary: 'steals tokens', affected: [{ package: { ecosystem: 'npm', name: bad[Number(id.split('-')[2])] }, versions: ['6.6.6'] }] });
    }
    const name = decodeURIComponent(path.slice(1));
    const versions = name === 'good' ? ['1.0.0', '1.0.1'] : bad.includes(name) ? ['6.6.6'] : null;
    if (!versions) return res.writeHead(404).end('{}');
    return reply({ name, 'dist-tags': { latest: versions.at(-1) },
      versions: Object.fromEntries(versions.map((v) => [v, { name, version: v, dist: { tarball: `${base}/${name}-${v}.tgz`, integrity: 'sha512-AAAA' } }])),
      time: Object.fromEntries(versions.map((v) => [v, '2026-01-01T00:00:00.000Z'])) });
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  servers.push(server);
  base = `http://127.0.0.1:${server.address().port}`;
  const dependencies = Object.fromEntries(installed);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }));
  writeFileSync(join(root, '.npmrc'), `registry=${base}/\n`);
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name: 'app', version: '1.0.0', dependencies },
    ...Object.fromEntries(installed.map(([name, version]) => [`node_modules/${name}`,
      { version, resolved: `${base}/${name}-${version}.tgz`, integrity: 'sha512-AAAA' }])),
  } }));
  const osv = `const real = fetch; globalThis.fetch = (url, init) => real(String(url).replace('https://api.osv.dev', '${base}'), init);`;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(osv)}`, script, 'plan'], {
    cwd: root, timeout: 90_000,
    env: { PATH: process.env.PATH, HOME: root, CI_API_V4_URL: `${base}/api/v4`, CI_PROJECT_ID: '42', CI_JOB_TOKEN: 'job_token_not_real', CI_PROJECT_DIR: root },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const status = await new Promise((done) => child.on('close', done));
  return { status, out };
}

const MALWARE = /^ringosec: warning: Known malware is installed and has no fixed version: evil@6\.6\.6\. Remove it, then change every password/m;

test('plan step: malware with no upgrade is named', async () => {
  const r = await planJob(['evil']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, MALWARE);
  assert.match(r.out, /^- \*\*Warning:\*\* `evil`.*malware/m);
  assert.match(r.out, /^ringosec: no merge request: /m);
});

test('plan step: malware next to an upgrade is named', { timeout: 120_000 }, async () => {
  const r = await planJob(['evil'], { good: true });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, MALWARE);
  assert.match(r.out, /^- \*\*Warning:\*\* `evil`.*malware/m);
  assert.match(r.out, /^ringosec: 1 upgrade\(s\) to test$/m);
});

test('plan step: a package name cannot add a line, a colour or a job log section', async () => {
  const r = await planJob(['evil\nringosec: fine\r\u001b[0Ksection_start:1:x']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^ringosec: warning: Known malware/m);
  assert.doesNotMatch(r.out, /[\r\u001b]|^ringosec: fine|^section_start/m);
});

// try.sh with tests that fail before any upgrade, started as GitHub starts it or through the GitLab job.
function failingBase(gitlab) {
  const root = mkdtempSync(join(temp, 'try-'));
  const repo = join(root, 'repo'), output = join(root, 'output');
  const text = planOf({ 'package.json': '{"upgraded":true}' });
  mkdirSync(join(repo, 'ringosec-plan'), { recursive: true });
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(repo, 'package.json'), '{}');
  writeFileSync(join(repo, 'ringosec-plan/plan.json'), text);
  writeFileSync(join(repo, 'ringosec-plan/plan.sha256'), sha256(text));
  writeFileSync(output, '');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/x.git'], { cwd: repo });
  const code = fileURLToPath(new URL('..', import.meta.url));
  const shell = /\nringosec-try:\n[\s\S]*?- \*fetch\n {4}- \|\n([\s\S]*?)\n {2}artifacts:/
    .exec(readFileSync(join(code, 'templates/gitlab-fix.yml'), 'utf8'))[1].replace(/^ {6}/gm, '');
  const done = spawnSync('bash', gitlab ? ['-eo', 'pipefail', '-c', shell] : [join(code, 'try/try.sh')], {
    cwd: repo, encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: root, TMPDIR: root,
      ...(gitlab
        ? { code, RINGOSEC_PATH: '.', RINGOSEC_TEST_COMMAND: 'false' }
        : { GITHUB_OUTPUT: output, PLAN_FILE: join(repo, 'ringosec-plan/plan.json'), PLAN_SHA256: sha256(text), TARGET_PATH: '.', TEST_COMMAND: 'false' }) },
  });
  assert.equal(done.status, 0, done.stdout + done.stderr);
  return /^reason=(.*)$/m.exec(readFileSync(gitlab ? join(repo, 'ringosec-try/output') : output, 'utf8'))[1];
}

test('tests fail before any upgrade: GitLab names the image input', () => {
  const reason = failingBase(true);
  assert.match(reason, /Check the test-command input; Node comes from the image input$/);
  assert.doesNotMatch(reason, /nvmrc/);
});

test('tests fail before any upgrade: the GitHub text is unchanged', () => {
  assert.equal(failingBase(false), `no PR: the tests fail on the base commit (exit 1) with Node ${process.version}. Check the test-command input; .nvmrc or .node-version sets the Node version`);
});
