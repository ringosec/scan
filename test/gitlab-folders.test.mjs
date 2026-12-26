// Two npm projects on GitLab: each folder has its own branch and merge request. A fake GitLab API on
// localhost and a real bare repo. No network, no GitLab.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openFixMr } from '../src/fix/gitlab.mjs';
import { branchFor } from '../src/fix/open.mjs';

const script = fileURLToPath(new URL('../src/fix/gitlab.mjs', import.meta.url));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const planFor = (folder) => JSON.stringify({
  upgrades: [], listed: [], warnings: [], leaveOneOut: [], group: { [`${folder}package-lock.json`]: `${folder}new\n` },
});

const temp = mkdtempSync(join(tmpdir(), 'ringosec-gitlab-folders-'));
const bare = join(temp, 'remote.git'), work = join(temp, 'work');
const ID = { GIT_AUTHOR_NAME: 'P', GIT_AUTHOR_EMAIL: 'p@example.com', GIT_COMMITTER_NAME: 'P', GIT_COMMITTER_EMAIL: 'p@example.com' };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...ID } }).trim();
const head = (branch) => git(bare, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);

// The merge requests are kept, and listed by state and source branch as GitLab does.
const mrs = [], queries = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const url = new URL(req.url, 'http://x');
  const reply = (value) => res.end(JSON.stringify(value));
  if (url.pathname.endsWith('/user')) return reply({ name: 'bot', email: 'bot@noreply.example.com' });
  if (url.pathname.endsWith('/pipelines/9/jobs')) return reply([{ id: 5, name: 'ringosec-try', status: 'success' }]);
  if (url.pathname.endsWith('/artifacts/ringosec-try/output')) return res.end('result=green\nindex=0\n');
  if (req.method === 'GET') {
    const query = Object.fromEntries(url.searchParams);
    queries.push(query);
    return reply(mrs.filter((m) => m.state === query.state && m.source_branch === query.source_branch));
  }
  const made = { iid: mrs.length + 1, state: 'opened', created_at: new Date().toISOString(), source_project_id: 42, ...JSON.parse(body) };
  mrs.push(made);
  return reply(made);
});
let api, base;
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(temp, { recursive: true, force: true });
});

const run = (folder) => openFixMr({
  planText: planFor(folder), planSha256: sha256(planFor(folder)), index: '0', api, projectId: '42', remote: bare,
  base: 'main', baseSha: base, title: 'T', body: 'B', token: 'glpat_test_value_not_real',
});
const cli = (mode, cwd, vars) => new Promise((done) => {
  const child = spawn(process.execPath, [script, mode], {
    cwd, timeout: 60_000,
    env: {
      PATH: process.env.PATH, HOME: temp, CI_API_V4_URL: api, CI_PROJECT_ID: '42', CI_JOB_TOKEN: 'job_token_not_real',
      CI_PIPELINE_ID: '9', CI_COMMIT_SHA: base, CI_PROJECT_URL: 'https://gitlab.example.com/g/r', ...vars,
    },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (status) => done({ status, out }));
});

test('setup', async () => {
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  writeFileSync(join(work, 'package-lock.json'), 'old\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', bare, 'main');
  base = git(work, 'rev-parse', 'main');
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  api = `http://127.0.0.1:${server.address().port}/api/v4`;
});

test('each folder opens its own merge request and leaves the others where they were', async () => {
  assert.equal((await run('web/')).result, 'opened');
  const web = head(branchFor('web'));
  assert.ok(web);
  assert.equal((await run('api/')).result, 'opened');
  assert.equal((await run('')).result, 'opened');
  assert.equal(head(branchFor('web')), web);
  assert.deepEqual(mrs.map((m) => m.source_branch), [branchFor('web'), branchFor('api'), 'ringosec/fix']);
});

test('plan step: closed merge requests are read from the folder\'s branch only', async () => {
  mkdirSync(join(work, 'web'));
  writeFileSync(join(work, 'web/package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
  queries.length = 0;
  const r = await cli('plan', work, { RINGOSEC_PATH: './web/' });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(queries.map((q) => [q.state, q.source_branch]), [['closed', branchFor('web')]]);
});

test('open step: the text to check it fetches the folder\'s branch', async () => {
  const dir = join(temp, 'job');
  mkdirSync(join(dir, 'ringosec-plan'), { recursive: true });
  writeFileSync(join(dir, 'ringosec-plan/plan.json'), planFor('web/'));
  writeFileSync(join(dir, 'ringosec-plan/plan.sha256'), sha256(planFor('web/')));
  const r = await cli('open', dir, { RINGOSEC_TOKEN: 'glpat_test_value_not_real' });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(`git fetch origin ${branchFor('web')} && `), r.out);
});

// Read as text: GitLab itself is not run here.
test('template header: two folders are two schedules, with the template\'s own schedule condition', () => {
  const text = readFileSync(new URL('../templates/gitlab-fix.yml', import.meta.url), 'utf8');
  const own = /^ {4}- if: '(\$CI_PIPELINE_SOURCE == "schedule" && \$CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH) &&/m.exec(text)[1];
  const shown = [...text.matchAll(/^# +- if: '(.*) && \$CI_PIPELINE_SCHEDULE_DESCRIPTION == "ringosec-fix (\w+)"'\n# +variables: \{ RINGOSEC_PATH: (\w+) \}$/gm)];
  assert.deepEqual(shown.map((m) => [m[1], m[2], m[3]]), [[own, 'web', 'web'], [own, 'api', 'api']]);
  // Only .ringosec has rules, so replacing them there covers all three jobs.
  assert.equal(text.match(/^ +rules:$/gm).length, 1);
});
