// The two Action modes of the weekly fix workflow (.github/workflows/fix.yml). `plan` writes plan.json
// with a read token; `open` turns the tested file set into the PR with the write token.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { entitlement } from '../entitlement.mjs';
import { prBody } from './body.mjs';
import { BRANCH, openFixPr } from './open.mjs';
import { planFix, selectionFor } from './plan.mjs';

const API = 'https://api.github.com';

// Workflow-command escaping: one line, so untrusted text cannot start a `::` command.
const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

function need(env, name) {
  if (!env[name]) throw new Error(`${name} is not set`);
  return env[name];
}

const summary = (env, text) => env.GITHUB_STEP_SUMMARY && appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);

// What is not upgraded, escaped as in a PR body: its "Not in this PR" section.
const notes = (listed, warnings) => (listed.length || warnings.length
  ? `\n${prBody({ upgrades: [], listed, warnings }).body.replace(/^[\s\S]*?\n(?=## Not in this PR\n)/, '')}`
  : '');

async function get(env, path) {
  const response = await fetch(`${API}/repos/${need(env, 'GITHUB_REPOSITORY')}${path}`, {
    headers: { authorization: `Bearer ${need(env, 'GITHUB_TOKEN')}`, accept: 'application/vnd.github+json', 'user-agent': 'ringosec' },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub GET ${path}: ${response.status}`);
  return response.json();
}

// Bodies of our PRs that were closed without merging: their upgrades are not proposed again.
async function closedBodies(env) {
  const repo = need(env, 'GITHUB_REPOSITORY');
  const head = encodeURIComponent(`${repo.split('/')[0]}:${BRANCH}`);
  const bodies = [];
  for (let page = 1; ; page++) {
    const pulls = await get(env, `/pulls?state=closed&head=${head}&per_page=100&page=${page}`);
    if (!Array.isArray(pulls)) throw new Error('GitHub pulls: not a list');
    bodies.push(...pulls
      .filter((p) => !p.merged_at && p.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase())
      .map((p) => String(p.body ?? '')));
    if (pulls.length < 100) return bodies;
  }
}

async function plan(env) {
  const file = need(env, 'RINGOSEC_PLAN_FILE');
  const nothing = (reason, rest = '') => {
    console.log(`ringosec: no PR: ${esc(reason)}`);
    summary(env, `ringosec: no PR: ${reason}${rest}`);
  };

  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  // A scheduled run's event may not describe the repository.
  const isPrivate = event.repository?.private ?? (await get(env, '')).private;
  const org = env.GITHUB_REPOSITORY_OWNER;
  const team = await entitlement({ isPrivate, org, api: env.RINGOSEC_API || undefined });
  if (team === 'inactive') return nothing('this is a private repo without the Team plan, and the Team plan is not on sale yet');
  if (team === 'unknown') console.log('ringosec: could not check the Team plan; going on');

  const out = await planFix({
    repo: env.GITHUB_WORKSPACE || process.cwd(),
    path: env.INPUT_PATH?.trim() || '.',
    closed: await closedBodies(env),
  });
  if (out.nothing) return nothing(out.nothing, notes(out.listed, out.warnings));

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out.text, 'utf8');
  appendFileSync(need(env, 'GITHUB_OUTPUT'), `plan-sha256=${out.sha256}\n`);
  if (out.plan.warnings.length) summary(env, notes([], out.plan.warnings));
  console.log(`ringosec: ${out.plan.upgrades.length} upgrade(s) to test`);
}

// An empty or odd value stays unrecorded: Number('') would claim exit 0.
const integer = (value) => (/^-?\d+$/.test(value ?? '') ? Number(value) : undefined);

async function open(env) {
  const bytes = readFileSync(need(env, 'RINGOSEC_PLAN_FILE'));
  const sha256 = need(env, 'RINGOSEC_PLAN_SHA256');
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('the plan does not match its sha256');
  const text = bytes.toString('utf8');
  const chosen = JSON.parse(text);
  const index = env.RINGOSEC_INDEX ?? '';
  if (!/^(0|[1-9]\d*)$/.test(index) || Number(index) > chosen.leaveOneOut.length) {
    throw new Error(`RINGOSEC_INDEX is not a whole number from 0 to ${chosen.leaveOneOut.length}`);
  }

  const repo = need(env, 'GITHUB_REPOSITORY');
  const baseSha = need(env, 'GITHUB_SHA');
  const { title, body } = prBody(selectionFor(chosen, index), {
    command: `npm ci && ${env.RINGOSEC_TEST_COMMAND || 'npm test'}`,
    node: env.RINGOSEC_NODE,
    repo,
    baseSha,
    baseExit: integer(env.RINGOSEC_BASE_EXIT),
    exit: integer(env.RINGOSEC_EXIT),
    runUrl: `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`,
    log: env.RINGOSEC_LOG,
  });

  // fix.yml sends "true" or "false". Only "false" writes.
  if (env.RINGOSEC_DRY_RUN !== 'false') {
    // The body quotes test output and advisory text: no line of it may be read as a command.
    const stop = `ringosec_${randomBytes(16).toString('hex')}`;
    const printed = env.GITHUB_TOKEN ? `${title}\n\n${body}`.replaceAll(env.GITHUB_TOKEN, '***') : `${title}\n\n${body}`;
    console.log(`ringosec: dry run, nothing is opened\n::stop-commands::${stop}\n${printed}\n::${stop}::`);
    return;
  }
  const out = await openFixPr({
    planText: text, planSha256: sha256, index, repo, base: need(env, 'GITHUB_REF_NAME'), baseSha, title, body,
    token: need(env, 'GITHUB_TOKEN'),
  });
  const line = `ringosec: ${out.result}: ${out.reason}${out.url ? ` ${out.url}` : ''}`;
  if (out.result === 'refused') throw new Error(line);
  console.log(esc(line));
  summary(env, line);
}

/** Runs `plan` or `open`; a failure becomes one escaped error annotation and a non-zero exit code. */
export async function runFix(env = process.env) {
  try {
    const mode = { plan, open }[env.RINGOSEC_MODE];
    if (!mode) throw new Error(`RINGOSEC_MODE must be plan or open, got ${env.RINGOSEC_MODE}`);
    await mode(env);
  } catch (error) {
    const message = String(error?.message ?? error);
    console.log(`::error title=ringosec::${esc(env.GITHUB_TOKEN ? message.replaceAll(env.GITHUB_TOKEN, '***') : message)}`);
    process.exitCode = 1;
  }
}
