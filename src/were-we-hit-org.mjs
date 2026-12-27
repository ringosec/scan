// were-we-hit for every repository of a GitHub organization: cloned one at a time to a temporary folder, searched, removed.
// Only reads: gh lists the repositories, git clones them, and nothing on GitHub changes.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wereWeHit } from './were-we-hit.mjs';

const ORG = /^[a-z\d](?:-?[a-z\d]){0,38}$/i;
const REPO = /^(?!\.{1,2}$)[\w.][\w.-]{0,99}$/;
const reason = (e) => String(e.stderr || e.message).trim().split('\n').at(-1);

function list(org) {
  let text;
  try {
    text = execFileSync('gh', ['api', '--hostname', 'github.com', '--paginate', `orgs/${org}/repos?per_page=100&type=all`, '--jq', '.[] | {name, fork} | tojson'], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 });
  } catch (e) {
    throw new Error(e.code === 'ENOENT' ? '--org needs the GitHub CLI, logged in: https://cli.github.com, then `gh auth login`' : `could not list the repos of ${org}: ${reason(e)}`);
  }
  try { return text.split('\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch { throw new Error(`could not read the list of repos of ${org}`); }
}

/**
 * Calls `each({ name, result })` or `each({ name, error })` for every repository that is not a fork; `result` is
 * wereWeHit()'s, or undefined for a repository without a commit. `progress(name, n, of)` comes before each one.
 * Returns the number of forks skipped.
 */
export async function wereWeHitOrg(org, wanted, { each, progress }) {
  if (!ORG.test(org)) throw new Error('--org takes the name of a GitHub organization');
  const all = list(org), repos = all.filter((r) => !r.fork);
  if (!repos.length) throw new Error(`Nothing searched: your gh login sees no repos in ${org}${all.length ? ' that are not forks' : ''}`);

  // git uses the gh login too, also when it fetches a lockfile later on. Only for this process.
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  Object.assign(process.env, {
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: 'credential.https://github.com.helper', [`GIT_CONFIG_VALUE_${n}`]: '!gh auth git-credential',
  });

  const tmp = mkdtempSync(join(tmpdir(), 'ringosec-org-'));
  const stop = () => { rmSync(tmp, { recursive: true, force: true }); process.exit(130); };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    for (const [i, { name }] of repos.entries()) {
      progress(name, i + 1, repos.length);
      const dir = join(tmp, String(i));
      try {
        if (typeof name !== 'string' || !REPO.test(name)) throw new Error('not a repository name');
        const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 });
        git('clone', '--quiet', '--no-checkout', '--no-tags', '--filter=blob:none', `https://github.com/${org}/${name}.git`, dir);
        // Make a local branch of each, so that the result says "side" and not "origin/side".
        git('-C', dir, 'fetch', '--quiet', '--no-tags', '--update-head-ok', 'origin', '+refs/heads/*:refs/heads/*');
        const empty = !git('-C', dir, 'for-each-ref', '--count=1', 'refs/heads');
        each({ name, result: empty ? undefined : await wereWeHit(dir, wanted) });
      } catch (e) {
        each({ name, error: reason(e) });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    rmSync(tmp, { recursive: true, force: true });
  }
  return all.length - repos.length;
}
