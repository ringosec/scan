// Commits the planned files to ringosec/fix and opens or updates its PR. Runs in the job that holds the
// write token: no checkout, no npm, no processes. The plan's hash, the index and every path are checked
// before the first API call.
import { createHash } from 'node:crypto';
import { blocked } from './select.mjs';

export const BRANCH = 'ringosec/fix';
const REF = `refs/heads/${BRANCH}`;
const HEADLINE = 'fix(deps): ringosec weekly upgrade';
const BOT = { login: 'github-actions[bot]', id: 41898282 };
const ZERO = '0'.repeat(40);
const MIN_DAYS = 6;
const FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml'];
export const SETTING = 'Turn on "Allow GitHub Actions to create and approve pull requests" '
  + '(repository Settings > Actions > General > Workflow permissions).';

class Refused extends Error {}
const refuse = (reason) => {
  throw new Refused(reason);
};

function safePath(path) {
  const parts = path.split('/');
  return !/[\\\p{Cc}]/u.test(path) && FILES.includes(parts.at(-1))
    && parts.every((p) => !['', '.', '..', '.git', 'node_modules'].includes(p.toLowerCase()));
}

// Everything that can be checked without the API. Returns the chosen { path: content }.
export function choose({ planText, planSha256, index, repo, baseSha }) {
  if (createHash('sha256').update(String(planText)).digest('hex') !== planSha256) refuse('the plan does not match its sha256');
  let sets;
  try {
    const { group, leaveOneOut } = JSON.parse(planText);
    sets = [group, ...leaveOneOut.map((s) => s.files)].map((files) => Object.entries(files));
  } catch {
    refuse('the plan is not the expected JSON');
  }
  for (const set of sets) {
    if (!set.length || set.some(([, content]) => typeof content !== 'string')) refuse('the plan has an empty or non-text file set');
    const bad = set.find(([path]) => !safePath(path));
    if (bad) refuse(`unsafe path in the plan: ${JSON.stringify(bad[0])}`);
  }
  if (!['string', 'number'].includes(typeof index) || !/^(0|[1-9]\d*)$/.test(index) || Number(index) >= sets.length) {
    refuse(`index is not a whole number from 0 to ${sets.length - 1}`);
  }
  if (!/^[\w-][\w.-]*\/(?!\.\.?$)[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(baseSha)) refuse('bad repository or base sha');
  return sets[Number(index)];
}

function github({ repo, token, api, fetch }) {
  const hide = (text) => (token ? String(text).replaceAll(token, '***') : String(text));
  async function send(method, url, data, { missing = false } = {}) {
    const what = `GitHub ${method} ${url}`;
    let response, text, value;
    try {
      response = await fetch(`${api}${url}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'ringosec' },
        body: data && JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      text = await response.text();
    } catch (error) {
      throw new Error(hide(`${what} failed: ${error.message}`));
    }
    if (missing && response.status === 404) return null;
    try {
      value = text ? JSON.parse(text) : {};
    } catch {
      value = undefined;
    }
    if (!response.ok || value === undefined) {
      const error = new Error(hide(`${what}: ${response.status} ${value?.message ?? 'not a JSON answer'}`));
      error.status = response.status;
      throw error;
    }
    return value;
  }
  const rest = (method, path, data, options) => send(method, `/repos/${repo}${path}`, data, options);
  async function graphql(query, input) {
    const { data, errors } = await send('POST', '/graphql', { query, variables: { input } });
    if (errors || !data) throw new Error(hide(`GitHub GraphQL: ${errors?.map((e) => e.message).join('; ') ?? 'no data'}`));
    return data;
  }
  return { rest, graphql };
}

// A commit is ours when GitHub itself signed it for the Actions bot, with our headline and one parent.
// A pushed commit can name the bot as author, but it cannot carry that signature.
export const isBot = (user) => user?.id === BOT.id && user.login === BOT.login;
export const isOurs = (c) => c.commit?.verification?.verified === true && isBot(c.author)
  && c.committer?.login === 'web-flow'
  && c.commit.message.split('\n')[0] === HEADLINE && c.parents?.length === 1;

const blobSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');

// The open PRs from this repo's own BRANCH, not a fork's. `get` answers a path under /repos/{repo}.
export async function openPulls(get, repo) {
  const pulls = await get(`/pulls?state=open&head=${encodeURIComponent(`${repo.split('/')[0]}:${BRANCH}`)}&per_page=100`);
  if (!Array.isArray(pulls)) throw new Error('GitHub pulls: not a list');
  return pulls.filter((p) => p.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase());
}

async function open({ rest, graphql }, files, { repo, base, baseSha, title, body, now, urgent }) {
  const mine = await openPulls((path) => rest('GET', path), repo);
  if (mine.length > 1 || (mine[0] && mine[0].base?.ref !== base)) refuse(`an open PR from ${BRANCH} targets another base branch`);
  const pr = mine[0];

  const ref = await rest('GET', `/git/ref/heads/${BRANCH}`, undefined, { missing: true });
  const head = ref?.object?.sha ?? null;
  if ((ref && !head) || (pr && !head)) throw new Error(`GitHub git/ref: no commit for ${BRANCH}`);

  if (head) {
    const diff = await rest('GET', `/compare/${baseSha}...${head}?per_page=100`);
    if (!Array.isArray(diff.commits) || !Array.isArray(diff.files) || diff.commits.length !== diff.total_commits) {
      throw new Error(`GitHub compare: cannot read every commit on ${BRANCH}`);
    }
    if (!diff.commits.every(isOurs)) refuse(`${BRANCH} has a commit that is not ours; merge or delete the branch to resume`);
    if (pr) {
      const same = diff.files.length === files.length
        && files.every(([path, text]) => diff.files.some((f) => f.filename === path && f.sha === blobSha(text)));
      if (same) return { result: 'unchanged', reason: 'the open PR already has the same files', number: pr.number, url: pr.html_url };
      const age = now - Date.parse(pr.created_at);
      if (Number.isNaN(age)) throw new Error('GitHub pulls: no creation date');
      if (urgent) {
        // The urgent run does not wait, but it only adds: the PR may be under review.
        const namesIn = (text) => [...blocked([String(text ?? '')])].map((pair) => pair.slice(0, pair.lastIndexOf('@')));
        const before = namesIn(pr.body), after = namesIn(body);
        if (!before.length || before.some((name) => !after.includes(name))) {
          const reason = before.length ? 'the update would lose an upgrade the open PR has' : 'the open PR does not say which upgrades it has';
          return { result: 'unchanged', reason, number: pr.number, url: pr.html_url };
        }
      } else if (age < MIN_DAYS * 86_400_000) {
        return { result: 'unchanged', reason: `the open PR is under ${MIN_DAYS} days old`, number: pr.number, url: pr.html_url };
      }
    }
  }

  const { node_id: repositoryId } = await rest('GET', '');
  // Moves refs in one atomic step, and only if each still points where we last saw it.
  const move = (...refUpdates) => graphql(
    'mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }',
    { repositoryId, refUpdates: refUpdates.map(([name, beforeOid, afterOid]) => ({ name, beforeOid, afterOid, force: true })) },
  );

  // Commit on a staging branch first: ringosec/fix then changes in one step, or not at all.
  const staging = `${BRANCH}-staging-${now.getTime()}`;
  await rest('POST', '/git/refs', { ref: `refs/heads/${staging}`, sha: baseSha });
  let oid;
  try {
    const data = await graphql(
      'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
      {
        branch: { repositoryNameWithOwner: repo, branchName: staging },
        expectedHeadOid: baseSha,
        message: { headline: HEADLINE },
        fileChanges: { additions: files.map(([path, text]) => ({ path, contents: Buffer.from(text).toString('base64') })) },
      },
    );
    oid = data.createCommitOnBranch?.commit?.oid;
    if (!oid) throw new Error('GitHub createCommitOnBranch: no commit id');
    await move([REF, head ?? ZERO, oid], [`refs/heads/${staging}`, oid, ZERO]);
  } catch (error) {
    await rest('DELETE', `/git/refs/heads/${staging}`).catch(() => {});
    throw error;
  }

  try {
    const saved = pr
      ? await rest('PATCH', `/pulls/${pr.number}`, { title, body })
      : await rest('POST', '/pulls', { title, body, head: BRANCH, base });
    return pr
      ? { result: 'updated', reason: 'new files for the open PR', number: saved.number, url: saved.html_url }
      : { result: 'opened', reason: 'no open PR on the branch', number: saved.number, url: saved.html_url };
  } catch (error) {
    // After an unclear answer (5xx, timeout) a new PR may exist, and removing its branch would close it.
    const certain = error.status >= 400 && error.status < 500 && !/already exists/i.test(error.message);
    if (pr || certain) {
      await move([REF, oid, head ?? ZERO]).catch((undo) => {
        error.message += `. ${BRANCH} could not be put back: ${undo.message}`;
      });
    }
    if (/not permitted to create/i.test(error.message)) error.message += ` ${SETTING}`;
    throw error;
  }
}

/**
 * Opens or updates the weekly fix PR.
 *
 * planText is the plan.json written by the plan job, in the shape resolveUpgrades() returns (other keys are
 * ignored). Index 0 is `group`; index n is `leaveOneOut[n - 1]`. Paths are relative to the repo root and
 * contents are whole files:
 *
 *     { "group": { "package.json": "…", "package-lock.json": "…" },
 *       "leaveOneOut": [ { "files": { "package-lock.json": "…" } } ] }
 *
 * @param {object} input
 * @param {string} input.planText
 * @param {string} input.planSha256 lowercase hex, from the plan job's output
 * @param {string|number} input.index the file set the try job chose
 * @param {string} input.repo "owner/name"
 * @param {string} input.base branch the PR goes into
 * @param {string} input.baseSha the commit the plan was made from
 * @param {string} input.title
 * @param {string} input.body
 * @param {string} input.token
 * @param {boolean} [input.urgent] update an open PR of any age, if it keeps every upgrade it has
 * @returns {Promise<{result: 'opened'|'updated'|'unchanged'|'refused', reason: string, number?: number, url?: string}>}
 * @throws when GitHub fails or answers something unexpected
 */
export async function openFixPr({ api = 'https://api.github.com', fetch = globalThis.fetch, now = new Date(), ...input }) {
  try {
    const files = choose(input);
    return await open(github({ ...input, api, fetch }), files, { ...input, now });
  } catch (error) {
    if (error instanceof Refused) return { result: 'refused', reason: error.message };
    throw error;
  }
}
