// The two Action modes of the weekly fix workflow (.github/workflows/fix.yml). `plan` writes plan.json
// with a read token; `open` turns the tested file set into the PR with the write token.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { readLockfile } from '../advisories.mjs';
import { cell, prBody } from './body.mjs';
import { askGitHub, BRANCH, branchFor, folderId, folderOf, isBot, openFixPr, openPulls, RULE, SETTING, stopsPr } from './open.mjs';
import { lockDir, planFix, selectionFor } from './plan.mjs';
import { monthlyReport } from './report.mjs';
import { blocked, compare, isMajor } from './select.mjs';

const API = 'https://api.github.com';

// Workflow-command escaping: one line, so untrusted text cannot start a `::` command.
const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

function need(env, name) {
  if (!env[name]) throw new Error(`${name} is not set`);
  return env[name];
}

const summary = (env, text) => env.GITHUB_STEP_SUMMARY && appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);

// What is not upgraded, escaped as in a PR body: its "Not in this PR" section, renamed, as no PR may come.
const notes = (listed, warnings) => (listed.length || warnings.length
  ? `\n${prBody({ upgrades: [], listed, warnings }).body.replace(/^[\s\S]*?## Not in this PR\n/, '## Not tested this week\n')}`
  : '');

// Malware that gets no PR: one warning on the run page for each kind, or nobody is told.
function warnMalware(warnings) {
  warn(warnings.filter((p) => !p.to), 'and has no fixed version', 'Remove it');
  warn(warnings.filter((p) => p.to), 'and only a major version (or 0.x minor) change fixes it', 'Upgrade it by hand or remove it');
}

function warn(malware, why, action) {
  const found = malware.flatMap((p) => p.from.map((v) => `${p.name}@${v}${p.to ? ` (fixed in ${p.to})` : ''}`));
  if (!found.length) return;
  const more = found.length > 10 ? ` and ${found.length - 10} more` : '';
  console.log(`::warning title=ringosec::${esc(`Known malware is installed ${why}: ${found.slice(0, 10).join(', ')}${more}. `
    + `${action}, then change every password, token and key that the computers it was installed on could read.`)}`);
}

async function get(env, path) {
  const { response, text } = await askGitHub(fetch, `${API}/repos/${need(env, 'GITHUB_REPOSITORY')}${path}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${need(env, 'GITHUB_TOKEN')}`, accept: 'application/vnd.github+json', 'user-agent': 'ringosec' },
  });
  if (!response.ok) throw new Error(`GitHub GET ${path}: ${response.status}`);
  return JSON.parse(text);
}

// Some events, such as a schedule, may leave the repository out of the payload.
async function defaultBranch(env) {
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  return event.repository?.default_branch ?? (await get(env, '')).default_branch;
}

const LOCKS = ['package-lock.json', 'pnpm-lock.yaml'];
const lockPath = (repo, dir) => relative(realpathSync(repo), join(dir, LOCKS.find((f) => existsSync(join(dir, f))) ?? LOCKS[0])).split(sep).join('/');
// The folder's own branch, and ringosec/fix, where its PRs went before.
const branchesOf = (folder) => [...new Set([branchFor(folder), BRANCH])];

// Our unmerged PRs in this state. Closed ones: their upgrades are not proposed again.
async function unmergedPrs(env, folder, state) {
  const repo = need(env, 'GITHUB_REPOSITORY');
  const found = [];
  for (const branch of branchesOf(folder)) {
    const head = encodeURIComponent(`${repo.split('/')[0]}:${branch}`);
    for (let page = 1; ; page++) {
      const pulls = await get(env, `/pulls?state=${state}&head=${head}&per_page=100&page=${page}`);
      if (!Array.isArray(pulls)) throw new Error('GitHub pulls: not a list');
      for (const p of pulls) {
        if (p.merged_at || p.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) continue;
        // A folder's run skips another project's PR on the shared branch. One that shows no lockfile counts.
        if (folder && branch === BRANCH) {
          const locks = (await get(env, `/pulls/${p.number}/files?per_page=100`))
            .map((f) => f.filename).filter((f) => LOCKS.includes(f.split('/').at(-1)));
          if (locks.length && !locks.some((f) => folderOf([f]) === folder)) continue;
        }
        found.push({ number: p.number, body: String(p.body ?? '') });
      }
      if (pulls.length < 100) break;
    }
  }
  return found;
}

// Our open PR when every upgrade in it is already in the lockfile, else undefined.
async function donePr(env, repo, path, folder) {
  const base = need(env, 'GITHUB_REF_NAME');
  for (const branch of branchesOf(folder)) {
    const [pr] = (await openPulls((url) => get(env, url), need(env, 'GITHUB_REPOSITORY'), branch))
      .filter((p) => isBot(p.user) && p.base?.ref === base);
    const done = pr && await isDone(env, repo, path, pr);
    if (done) return { number: pr.number, base };
  }
}

async function isDone(env, repo, path, pr) {
  const targets = [...blocked([pr?.body ?? ''])].map((t) => [t.slice(0, t.lastIndexOf('@')), t.slice(t.lastIndexOf('@') + 1)]);
  if (!targets.length || targets.some(([name, to]) => !name || !/^\d+\.\d+\.\d+/.test(to))) return false;

  const dir = lockDir(repo, path, true);
  const { packages } = readLockfile(dir, { pnpm: true });
  // A copy on another major is not what this upgrade was for.
  const missing = targets.some(([name, to]) => packages.some((p) => p.name === name && !isMajor(p.version, to) && compare(p.version, to) < 0));
  if (missing) return false;
  // A PR made for another folder says nothing about this lockfile.
  const lock = lockPath(repo, dir);
  const files = await get(env, `/pulls/${pr.number}/files?per_page=100`);
  return files.some((f) => f.filename === lock);
}

// A repository rule can refuse our branch after an hour of tests. Only a warning: the token may be allowed to
// pass the rule. A rules call that fails says nothing.
async function warnRules(env, folder) {
  const branch = branchFor(folder);
  try {
    for (const name of [branch, `${branch}-staging-0`]) {
      const rules = await get(env, `/rules/branches/${name}?per_page=100`);
      if (!rules.some((r) => ['creation', 'update', 'non_fast_forward'].includes(r.type))) continue;
      console.log(`::warning title=ringosec::${esc(RULE)}`);
      summary(env, `\n${RULE}`);
      return;
    }
  } catch {}
}

// Why the tests need not run: open() would not write the PR now. A check that fails says nothing.
async function stopped(env, files, left) {
  // A dry run always shows a result.
  if (env.RINGOSEC_DRY_RUN !== 'false') return false;
  let stop;
  try {
    stop = await stopsPr({
      files, repo: need(env, 'GITHUB_REPOSITORY'), base: need(env, 'GITHUB_REF_NAME'), baseSha: need(env, 'GITHUB_SHA'), token: need(env, 'GITHUB_TOKEN'),
      urgent: env.RINGOSEC_URGENT === 'true',
    });
  } catch (error) {
    console.log(`ringosec: the open PR was not checked: ${esc(error.message)}`);
  }
  if (!stop) return false;
  const todo = /merge/.test(stop.reason) ? '' : '. Merge it, or close it to skip these upgrades';
  const line = `the tests did not run: ${stop.reason}${stop.url ? `: ${stop.url}` : ''}${todo}`;
  console.log(`::${stop.result === 'refused' ? 'warning' : 'notice'} title=ringosec::${esc(line)}`);
  summary(env, `ringosec: ${line}${left}`);
  return true;
}

async function plan(env) {
  const file = need(env, 'RINGOSEC_PLAN_FILE');
  const nothing = (reason, rest = '') => {
    console.log(`ringosec: no PR: ${esc(reason)}`);
    summary(env, `ringosec: no PR: ${reason}${rest}`);
  };

  // The PR targets the branch the run started from. Only "false" writes, as in open: a dry run may start anywhere.
  if (env.RINGOSEC_DRY_RUN === 'false') {
    const main = await defaultBranch(env);
    if (need(env, 'GITHUB_REF_NAME') !== main) return nothing(`it was not started from the default branch. Start it from ${main}.`);
  }

  const repo = env.GITHUB_WORKSPACE || process.cwd();
  const path = env.INPUT_PATH?.trim() || '.';
  const urgent = env.RINGOSEC_URGENT === 'true';
  const folder = folderOf([lockPath(repo, lockDir(repo, path, true))]);
  const out = await planFix({
    repo, path, urgent, pnpm: true, closed: await unmergedPrs(env, folder, 'closed'),
    openBody: urgent ? (await unmergedPrs(env, folder, 'open'))[0]?.body : undefined,
  });
  warnMalware(out.nothing ? out.warnings : out.plan.warnings);
  if (out.nothing) {
    nothing(out.nothing, notes(out.listed, out.warnings));
    try {
      const pr = await donePr(env, repo, path, folder);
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

  // After the plan, not before: its malware warning must come every week.
  const left = `${out.late ? `\nringosec: ${out.late}.\n` : ''}${notes(out.plan.listed, out.plan.warnings)}`;
  if (out.late) console.log(`ringosec: ${out.late}`);
  if (await stopped(env, out.plan.group, left)) return;

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out.text, 'utf8');
  // Two calls of the workflow in one run need two artifact names. By the folder asked for: workspaces share a lockfile.
  const asked = folderId(relative(resolve(repo), resolve(repo, path)).split(sep).join('/'));
  appendFileSync(need(env, 'GITHUB_OUTPUT'), `plan-sha256=${out.sha256}\n${asked && `artifact=ringosec-plan-${asked}\n`}`);
  // There may be no PR after the tests, so what was left out is said here too.
  if (left) summary(env, left);
  await warnRules(env, folder);
  console.log(`ringosec: ${out.plan.upgrades.length} upgrade(s) to test`);
}

// Last month's report, on the first scheduled run of a month: the weekly one falls on day 1 to 7. It never stops the plan.
async function report(env) {
  const now = new Date();
  if (env.GITHUB_EVENT_NAME !== 'schedule' || now.getUTCDate() > 7) return;
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1)).toISOString().slice(0, 7);
  const limit = AbortSignal.timeout((Number(env.RINGOSEC_REPORT_SECONDS) || 60) * 1000);
  try {
    const text = await monthlyReport(need(env, 'GITHUB_REPOSITORY'), month, {
      token: need(env, 'GITHUB_TOKEN'),
      fetch,
      signal: limit,
    });
    if (text) summary(env, `\n${text}`);
  } catch (error) {
    const line = "ringosec: last month's report is missing:";
    console.log(esc(`${line} ${error.message}`));
    summary(env, `\n${line} ${cell(error.message, 300)}`);
  }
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
  const files = Number(index) ? chosen.leaveOneOut[Number(index) - 1].files : chosen.group;
  const pnpm = Object.keys(files).some((path) => path.endsWith('pnpm-lock.yaml'));
  const { title, body } = prBody(selectionFor(chosen, index, env.RINGOSEC_NO_INSTALL), {
    branch: branchFor(folderOf(Object.keys(files))),
    folder: folderOf(Object.keys(files)),
    files: Object.keys(files),
    lockfile: pnpm ? 'pnpm-lock.yaml' : undefined,
    command: `${pnpm ? 'pnpm install --frozen-lockfile' : 'npm ci'} && ${env.RINGOSEC_TEST_COMMAND || 'npm test'}`,
    node: env.RINGOSEC_NODE,
    repo,
    baseSha,
    baseExit: integer(env.RINGOSEC_BASE_EXIT),
    exit: integer(env.RINGOSEC_EXIT),
    runUrl: `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`,
    flaky: env.RINGOSEC_FLAKY,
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
    token: need(env, 'GITHUB_TOKEN'), urgent: env.RINGOSEC_URGENT === 'true',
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
    if (mode === plan) await report(env);
  } catch (error) {
    const message = String(error?.message ?? error);
    console.log(`::error title=ringosec::${esc(env.GITHUB_TOKEN ? message.replaceAll(env.GITHUB_TOKEN, '***') : message)}`);
    process.exitCode = 1;
  }
}
