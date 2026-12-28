// The weekly fix for GitLab (templates/gitlab-fix.yml). `plan` writes ringosec-plan/; `open` turns the tested
// file set into one merge request. `open` holds the write token: no checkout, no npm, and the only process
// it starts is git, in an empty repository of its own.
//
// GitLab's commits API has no "only if the branch is still here", so the branch is written with
// `git push --force-with-lease`. It does not sign a token's commits either, so ours carry an HMAC of their
// parent and tree, keyed by the token: a commit a person made, amended or rebased does not verify.
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clean, malwareLines, notes, prBody } from './body.mjs';
import { branchFor, choose, folderOf, headlineFor } from './open.mjs';
import { lockDir, planFix, selectionFor } from './plan.mjs';
import { touchedFrom } from './touched.mjs';

const MIN_DAYS = 6;
const TRY_JOB = 'ringosec-try';
const DIR = 'ringosec-plan';

const need = (env, name) => {
  if (!env[name]) throw new Error(`${name} is not set`);
  return env[name];
};

/** One request to `api`. `token` is one header object; its value never appears in an error. */
async function call(api, token, path, { method = 'GET', data, text = false } = {}) {
  const hide = (s) => Object.values(token).reduce((out, v) => out.replaceAll(v, '***'), String(s));
  const what = `GitLab ${method} ${path}`;
  let response, body;
  try {
    response = await fetch(`${api}${path}`, {
      method,
      // git blocks this process for seconds between calls, and a server may close an idle connection meanwhile.
      headers: { ...token, ...(data && { 'content-type': 'application/json' }), 'user-agent': 'ringosec', connection: 'close' },
      body: data && JSON.stringify(data),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    body = await response.text();
  } catch (error) {
    throw new Error(hide(`${what} failed: ${error.cause?.message || error.message}`));
  }
  let value;
  try {
    value = text && response.ok ? body : JSON.parse(body);
  } catch {
    value = undefined;
  }
  if (!response.ok || value === undefined) {
    const error = new Error(hide(`${what}: ${response.status} ${JSON.stringify(value?.message ?? value?.error ?? 'not a JSON answer')}`));
    error.status = response.status;
    throw error;
  }
  return value;
}

// Every page of a list.
async function all(api, token, path) {
  const out = [];
  for (let page = 1; ; page++) {
    const list = await call(api, token, `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    if (!Array.isArray(list)) throw new Error(`GitLab GET ${path}: not a list`);
    out.push(...list);
    if (list.length < 100) return out;
  }
}

// The folder's branch, by the plan job's checked output: never by the file set the test job chose.
const branchOf = (planText) => branchFor(folderOf(Object.keys(JSON.parse(planText).group)));

// Our merge requests in one state: from the folder's branch, and not from a fork.
const mergeRequests = async (api, token, projectId, state, branch) =>
  (await all(api, token, `/projects/${projectId}/merge_requests?state=${state}&source_branch=${encodeURIComponent(branch)}`))
    .filter((m) => String(m.source_project_id) === String(projectId));

// git in an empty bare repository. The token travels in the environment, not in the arguments or a file.
function gitIn(dir, remote, token) {
  const basic = Buffer.from(`oauth2:${token}`).toString('base64');
  const config = [[`http.${remote}.extraHeader`, `Authorization: Basic ${basic}`], ['http.followRedirects', 'false']];
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
  };
  return (args, { input, extra } = {}) => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8', input, env: { ...env, ...extra }, timeout: 120_000, stdio: 'pipe',
      }).trim();
    } catch (error) {
      const said = String(error.stderr || error.message).replaceAll(token, '***').replaceAll(basic, '***');
      throw new Error(`git ${args[0]}: ${said.trim().slice(0, 1000)}`);
    }
  };
}

const signature = (token, parent, tree, files) =>
  createHmac('sha256', token).update(JSON.stringify([parent, tree, files])).digest('hex');

// The file list of a commit we made with this token, or null: anyone else's commit.
function ourFiles(git, oid, token) {
  const commit = git(['cat-file', 'commit', oid]);
  const at = commit.indexOf('\n\n');
  const header = commit.slice(0, at).split('\n');
  const parents = header.filter((l) => l.startsWith('parent '));
  const tree = header[0].slice('tree '.length);
  const files = /^Ringosec-Files: (.+)$/m.exec(commit.slice(at))?.[1];
  const signed = /^Ringosec-Signature: ([0-9a-f]{64})$/m.exec(commit.slice(at))?.[1];
  return parents.length === 1 && files && signed === signature(token, parents[0].slice('parent '.length), tree, files) ? files : null;
}

async function write(git, gitlab, files, { planText, api, projectId, remote, base, baseSha, title, body, token, now }) {
  const branch = branchOf(planText);
  const ref = `refs/heads/${branch}`;
  const refuse = (reason) => ({ result: 'refused', reason });
  const project = `/projects/${projectId}`;
  const mine = await mergeRequests(api, gitlab, projectId, 'opened', branch);
  if (mine.length > 1 || (mine[0] && mine[0].target_branch !== base)) {
    return refuse(`an open merge request from ${branch} has another target branch`);
  }
  const mr = mine[0];
  const names = JSON.stringify(files.map(([path]) => path).sort());

  git(['init', '-q', '--bare']);
  const head = git(['ls-remote', remote, ref]).split('\t')[0];
  if (mr && !head) throw new Error(`git ls-remote: no commit for ${branch}`);
  if (head) {
    git(['fetch', '-q', '--depth=1', remote, head]);
    const signed = ourFiles(git, head, token);
    // A commit we did not sign is only replaced once it was merged: exactly this head, into this base.
    const finished = async () => !mr && (await mergeRequests(api, gitlab, projectId, 'merged', branch))
      .some((m) => m.sha === head && m.target_branch === base);
    if (signed === null && !await finished()) {
      return refuse(`${branch} has a commit that is not ours (or was made with an earlier token); merge or delete the branch to resume`);
    }
    if (mr) {
      const at = { result: 'unchanged', number: mr.iid, url: mr.web_url };
      const blob = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
      const same = signed === names
        && files.every(([path, text]) => git(['ls-tree', head, '--', path]).split(/\s+/)[2] === blob(text));
      if (same) return { ...at, reason: 'the open merge request already has the same files' };
      const age = now - Date.parse(mr.created_at);
      if (Number.isNaN(age)) throw new Error('GitLab merge requests: no creation date');
      if (age < MIN_DAYS * 86_400_000) return { ...at, reason: `the open merge request is under ${MIN_DAYS} days old` };
    }
  }

  // The commit, built on the base commit without a checkout.
  const user = await call(api, gitlab, '/user');
  git(['fetch', '-q', '--depth=1', remote, baseSha]);
  const index = { extra: { GIT_INDEX_FILE: join(git(['rev-parse', '--absolute-git-dir']), 'ringosec-index') } };
  git(['read-tree', baseSha], index);
  for (const [path, text] of files) {
    const oid = git(['hash-object', '-w', '--stdin'], { input: text });
    git(['update-index', '--add', '--cacheinfo', `100644,${oid},${path}`], index);
  }
  const tree = git(['write-tree'], index);
  const who = { name: user.name || 'ringosec', email: user.commit_email || user.email || 'ringosec@noreply.invalid' };
  const oid = git(['commit-tree', tree, '-p', baseSha], {
    input: `${headlineFor(title)}\n\nRingosec-Files: ${names}\nRingosec-Signature: ${signature(token, baseSha, tree, names)}\n`,
    extra: { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email },
  });
  // Moves the branch only if it is still where we saw it ('' = still absent).
  const move = (from, to) => git(['push', '-q', `--force-with-lease=${ref}:${from}`, remote, `${to}:${ref}`]);
  try {
    move(head, oid);
  } catch (error) {
    if (git(['ls-remote', remote, ref]).split('\t')[0] !== head) return refuse(`${branch} moved while we were writing; nothing was changed`);
    throw error;
  }

  try {
    const saved = mr
      ? await call(api, gitlab, `${project}/merge_requests/${mr.iid}`, { method: 'PUT', data: { title, description: body } })
      : await call(api, gitlab, `${project}/merge_requests`, {
        method: 'POST', data: { title, description: body, source_branch: branch, target_branch: base, remove_source_branch: true },
      });
    return mr
      ? { result: 'updated', reason: 'new files for the open merge request', number: saved.iid, url: saved.web_url }
      : { result: 'opened', reason: 'no open merge request on the branch', number: saved.iid, url: saved.web_url };
  } catch (error) {
    // After an unclear answer (5xx, timeout, 409) a merge request may exist: its branch stays.
    if (!mr && error.status >= 400 && error.status < 500 && error.status !== 409) {
      try {
        move(oid, head);
      } catch (undo) {
        error.message += `. ${branch} could not be put back: ${undo.message}`;
      }
    }
    throw error;
  }
}

/**
 * Opens or updates the weekly fix merge request. The plan is checked as openFixPr checks it, before any call.
 *
 * @param {object} input planText, planSha256, index as openFixPr takes them
 * @param {string} input.api CI_API_V4_URL
 * @param {string} input.projectId
 * @param {string} input.remote the project's git URL
 * @param {string} input.base branch the merge request goes into
 * @param {string} input.baseSha the commit the plan was made from
 * @returns {Promise<{result: 'opened'|'updated'|'unchanged'|'refused', reason: string, number?: number, url?: string}>}
 */
export async function openFixMr({ now = new Date(), ...input }) {
  let files;
  try {
    // choose() also checks a GitHub "owner/name"; GitLab is addressed by the numeric project id.
    files = choose({ ...input, repo: 'gitlab/project' });
    if (!/^\d+$/.test(input.projectId)) throw new Error('bad project id');
  } catch (error) {
    return { result: 'refused', reason: error.message };
  }
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-mr-'));
  try {
    return await write(gitIn(dir, input.remote, input.token), { 'private-token': input.token }, files, { ...input, now });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function plan(env) {
  // The job token can list merge requests on current GitLab; an older one needs a read_api token.
  const token = env.RINGOSEC_READ_TOKEN ? { 'private-token': env.RINGOSEC_READ_TOKEN } : { 'job-token': need(env, 'CI_JOB_TOKEN') };
  const repo = env.CI_PROJECT_DIR || process.cwd();
  const path = env.RINGOSEC_PATH?.trim() || '.';
  // The folder with the lockfile, as the plan's file paths name it: a workspace uses the root.
  const folder = relative(realpathSync(repo), lockDir(repo, path)).split(sep).join('/');
  const closed = await mergeRequests(need(env, 'CI_API_V4_URL'), token, need(env, 'CI_PROJECT_ID'), 'closed', branchFor(folder));
  const out = await planFix({
    repo,
    path,
    closed: closed.map((m) => ({ number: m.iid, body: String(m.description ?? '') })),
  });
  mkdirSync(DIR, { recursive: true });
  writeFileSync(join(DIR, 'plan.sha256'), out.sha256 ?? '');
  // Said every week, with or without an upgrade: the tests may fail and leave no merge request to read.
  const { listed, warnings } = out.nothing ? out : out.plan;
  for (const line of malwareLines(warnings)) console.log(`ringosec: warning: ${clean(line)}`);
  const left = notes(listed.filter((p) => !p.fixed), warnings);
  if (left) console.log(left);
  if (out.nothing) return console.log(`ringosec: no merge request: ${out.nothing}`);
  writeFileSync(join(DIR, 'plan.json'), out.text, 'utf8');
  if (out.late) console.log(`ringosec: ${out.late}`);
  console.log(`ringosec: ${out.plan.upgrades.length} upgrade(s) to test`);
}

// The `key=value` and `key<<END` lines try.sh writes.
function outputs(text) {
  const out = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const [, key, mark, value] = /^([\w-]+)(=|<<)(.*)$/.exec(lines[i]) ?? [];
    if (mark === '=') out[key] = value;
    if (mark !== '<<') continue;
    const end = lines.indexOf(value, i + 1);
    if (end < 0) break;
    out[key] = lines.slice(i + 1, end).join('\n');
    i = end;
  }
  return out;
}

// The test job's result, read as data over the API. Taking its artifacts with `needs` would also take any
// dotenv report a package in that job uploaded, and that sets variables in this job.
async function testResult(api, token, projectId, pipelineId) {
  const jobs = await all(api, token, `/projects/${projectId}/pipelines/${pipelineId}/jobs`);
  const job = jobs.find((j) => j.name === TRY_JOB && j.status === 'success');
  if (!job) throw new Error(`no successful ${TRY_JOB} job in this pipeline`);
  return outputs(await call(api, token, `/projects/${projectId}/jobs/${job.id}/artifacts/ringosec-try/output`, { text: true }));
}

const integer = (value) => (/^-?\d+$/.test(value ?? '') ? Number(value) : undefined);

async function open(env) {
  const sha256 = readFileSync(join(DIR, 'plan.sha256'), 'utf8').trim();
  if (!sha256) return console.log('ringosec: no merge request: the plan job found nothing to upgrade');
  const bytes = readFileSync(join(DIR, 'plan.json'));
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('the plan does not match its sha256');
  const text = bytes.toString('utf8');

  const api = need(env, 'CI_API_V4_URL');
  const projectId = need(env, 'CI_PROJECT_ID');
  const token = need(env, 'RINGOSEC_TOKEN');
  const tried = await testResult(api, { 'private-token': token }, projectId, need(env, 'CI_PIPELINE_ID'));
  if (tried.result !== 'green') return console.log(`ringosec: no merge request: ${JSON.stringify(tried.reason ?? 'the test job reported no result')}`);

  const projectUrl = need(env, 'CI_PROJECT_URL');
  const baseSha = need(env, 'CI_COMMIT_SHA');
  const chosen = JSON.parse(text);
  const selection = selectionFor(chosen, tried.index, tried['no-install'], tried.failed);
  const files = Number(tried.index) ? chosen.leaveOneOut[Number(tried.index) - 1].files : chosen.group;
  const { title, body: quoted } = prBody(selection, {
    branch: branchOf(text),
    folder: folderOf(Object.keys(files)),
    files: Object.keys(files),
    command: `npm ci && ${env.RINGOSEC_TEST_COMMAND || 'npm test'}`,
    node: tried.node,
    projectUrl,
    baseSha,
    baseExit: integer(tried['base-exit']),
    exit: integer(tried.exit),
    runUrl: env.CI_JOB_URL,
    flaky: tried.flaky,
    touched: touchedFrom(tried.touched, chosen.upgrades),
    lintOnly: tried['lint-only'] === 'true',
    snapshots: tried.snapshots === 'true',
    log: tried.log,
  });
  // GitLab runs a line that starts with `/merge` as a command. New versions skip code blocks; do not rely on it.
  const body = quoted.replace(/^(\s*)\//gm, '$1\u200b/');

  // Only "false" writes.
  if (env.RINGOSEC_DRY_RUN !== 'false') {
    console.log(`ringosec: dry run, nothing is opened\n\n${title}\n\n${body}`.replaceAll(token, '***'));
    return;
  }
  const out = await openFixMr({
    planText: text, planSha256: sha256, index: tried.index, api, projectId, remote: `${projectUrl}.git`,
    base: need(env, 'CI_COMMIT_BRANCH'), baseSha, title, body, token,
  });
  const line = `ringosec: ${out.result}: ${out.reason}${out.url ? ` ${out.url}` : ''}`;
  if (out.result === 'refused') throw new Error(line);
  console.log(line);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const mode = { plan, open }[process.argv[2]];
    if (!mode) throw new Error('usage: gitlab.mjs plan|open');
    await mode(process.env);
  } catch (error) {
    let message = String(error?.message ?? error);
    for (const t of [process.env.RINGOSEC_TOKEN, process.env.RINGOSEC_READ_TOKEN]) if (t) message = message.replaceAll(t, '***');
    console.log(`ringosec: error: ${message}`);
    process.exitCode = 1;
  }
}
