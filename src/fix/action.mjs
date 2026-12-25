// The two Action modes of the weekly fix workflow (.github/workflows/fix.yml). `plan` writes plan.json
// with a read token; `open` turns the tested file set into the PR with the write token.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { readLockfile } from '../advisories.mjs';
import { prBody } from './body.mjs';
import { BRANCH, isBot, openFixPr, openPulls, SETTING } from './open.mjs';
import { lockDir, planFix, selectionFor } from './plan.mjs';
import { blocked, compare, isMajor } from './select.mjs';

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

// Malware with no fixed version gets no PR: one warning on the run page, or nobody is told.
function warnMalware(warnings) {
  const found = warnings.flatMap((p) => p.from.map((v) => `${p.name}@${v}`));
  if (!found.length) return;
  const more = found.length > 10 ? ` and ${found.length - 10} more` : '';
  console.log(`::warning title=ringosec::${esc(`Known malware is installed and has no fixed version: ${found.slice(0, 10).join(', ')}${more}. `
    + 'Remove it, then change every password, token and key that the computers it was installed on could read.')}`);
}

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

// Our open PR when every upgrade in it is already in the lockfile, else undefined.
async function donePr(env, repo, path) {
  const base = need(env, 'GITHUB_REF_NAME');
  const [pr] = (await openPulls((url) => get(env, url), need(env, 'GITHUB_REPOSITORY')))
    .filter((p) => isBot(p.user) && p.base?.ref === base);
  const targets = [...blocked([pr?.body ?? ''])].map((t) => [t.slice(0, t.lastIndexOf('@')), t.slice(t.lastIndexOf('@') + 1)]);
  if (!targets.length || targets.some(([name, to]) => !name || !/^\d+\.\d+\.\d+/.test(to))) return undefined;

  const dir = lockDir(repo, path);
  const { packages } = readLockfile(dir);
  // A copy on another major is not what this upgrade was for.
  const missing = targets.some(([name, to]) => packages.some((p) => p.name === name && !isMajor(p.version, to) && compare(p.version, to) < 0));
  if (missing) return undefined;
  // A PR made for another folder says nothing about this lockfile.
  const lock = relative(realpathSync(repo), join(dir, 'package-lock.json')).split(sep).join('/');
  const files = await get(env, `/pulls/${pr.number}/files?per_page=100`);
  return files.some((f) => f.filename === lock) ? { number: pr.number, base } : undefined;
}

async function plan(env) {
  const file = need(env, 'RINGOSEC_PLAN_FILE');
  const nothing = (reason, rest = '') => {
    console.log(`ringosec: no PR: ${esc(reason)}`);
    summary(env, `ringosec: no PR: ${reason}${rest}`);
  };

  const repo = env.GITHUB_WORKSPACE || process.cwd();
  const path = env.INPUT_PATH?.trim() || '.';
  const out = await planFix({ repo, path, closed: await closedBodies(env) });
  warnMalware(out.nothing ? out.warnings : out.plan.warnings);
  if (out.nothing) {
    nothing(out.nothing, notes(out.listed, out.warnings));
    try {
      const pr = await donePr(env, repo, path);
      if (!pr) return;
      const line = `#${pr.number} is no longer needed: its upgrades are already in ${pr.base}. You can close it.`;
      console.log(`::notice title=ringosec::${esc(line)}`);
      summary(env, `\n${line}`);
    } catch (error) {
      const line = `ringosec: the open PR was not checked: ${error.message}`;
      console.log(esc(line));
      summary(env, `\n${line}`);
    }
    return;
  }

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
    summary(env, `ringosec: dry run, nothing is opened\n\nSet \`dry-run: false\` in the workflow file that calls the weekly fix.\n\n${SETTING}\n\n${printed}`);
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
