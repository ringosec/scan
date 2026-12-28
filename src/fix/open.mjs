// Commits the planned files to the folder's branch (ringosec/fix for the repo root) and opens or updates its PR. Runs in the job that holds the
// write token: no checkout, no npm, no processes. The plan's hash, the index and every path are checked
// before the first API call.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { blocked } from './select.mjs';

export const BRANCH = 'ringosec/fix';
const MAJOR_BRANCH = 'ringosec/major';
const HEADLINES = ['fix(deps): ringosec weekly upgrade', 'chore(deps-dev): ringosec weekly upgrade'];
// The commit gets the title's type: a squash merge can use either as its message.
export const headlineFor = (title) => HEADLINES[title.startsWith('chore(deps-dev): ') ? 1 : 0];
const BOT = { login: 'github-actions[bot]', id: 41898282 };
const ZERO = '0'.repeat(40);
const MIN_DAYS = 6;
const FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml'];
export const SETTING = 'Turn on "Allow GitHub Actions to create and approve pull requests" '
  + '(repository Settings > Actions > General > Workflow permissions).';
export const RULE = 'A rule in Settings > Rules stops GitHub Actions from creating or updating branches that start with ringosec/: '
  + 'leave those branches out of that rule.';

class Refused extends Error {}
const refuse = (reason) => {
  throw new Refused(reason);
};

function safePath(path) {
  const parts = path.split('/');
  return !/[\\\p{Cc}]/u.test(path) && FILES.includes(parts.at(-1))
    && parts.every((p) => !['', '.', '..', '.git', 'node_modules'].includes(p.toLowerCase()));
}

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);
// `web`, `./web` and `web/` are one folder; the repo root is ''.
export const folderName = (folder) => posix.join('.', folder, '.').replace(/^\.$/, '');
// A folder as a short word that is safe in a git ref, a shell line and an artifact name, and its hash,
// so two folders never share one. '' for the repo root.
export function folderId(folder) {
  const name = folderName(folder);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '');
  return name && `${slug || 'x'}-${hash(name)}`;
}
// Not ringosec/fix/…: git cannot hold that next to ringosec/fix.
export const branchFor = (folder, major) => `${major === true ? MAJOR_BRANCH : BRANCH}${folderId(folder) && `-dir-${folderId(folder)}`}`;
export const isFixBranch = (ref) => [BRANCH, MAJOR_BRANCH].includes(ref) || /^ringosec\/(fix|major)-dir-[a-z0-9-]+-[0-9a-f]{12}$/.test(ref);
export const isMajorBranch = (ref) => isFixBranch(ref) && ref.startsWith(MAJOR_BRANCH);

// The folders whose lockfile these paths hold. A PR or a plan for one project has exactly one.
const lockFolders = (paths) => paths.filter((p) => ['package-lock.json', 'pnpm-lock.yaml'].includes(posix.basename(p))).map((p) => folderName(posix.dirname(p)));
export const folderOf = (paths) => lockFolders(paths)[0] ?? folderName(posix.dirname(paths[0] ?? '.'));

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

// One request to GitHub, and its text. A GET is tried twice more after a short failure. A write is never repeated:
// it may have worked although the answer was lost. init.signal is the caller's own limit: once it ends, nothing is tried again.
export async function askGitHub(fetch, url, init) {
  const waits = init.method === 'GET' ? [1000, 3000] : [];
  for (let i = 0; ; i++) {
    let response, text, failure;
    try {
      response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(init.signal ? [init.signal] : [])]) });
      text = await response.text();
    } catch (error) {
      failure = error;
    }
    const asked = failure ? 0 : (Number(response.headers.get('retry-after')) || 0) * 1000;
    const again = failure || response.status === 429 || response.status >= 500;
    if (again && i < waits.length && asked <= 10_000 && !init.signal?.aborted) {
      await new Promise((done) => setTimeout(done, Math.max(waits[i], asked)));
      init.signal?.throwIfAborted();
      continue;
    }
    if (failure) throw failure;
    return { response, text };
  }
}

function github({ repo, token, api, fetch }) {
  const hide = (text) => (token ? String(text).replaceAll(token, '***') : String(text));
  async function send(method, url, data, { missing = false } = {}) {
    const what = `GitHub ${method} ${url}`;
    let response, text, value;
    try {
      ({ response, text } = await askGitHub(fetch, `${api}${url}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'ringosec' },
        body: data && JSON.stringify(data),
      }));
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
  && HEADLINES.includes(c.commit.message.split('\n')[0]) && c.parents?.length === 1;
// A merge GitHub made and signed: "Update branch", but its conflict editor makes the same, so check the files too.
export const isUpdate = (c) => c.commit?.verification?.verified === true && c.committer?.login === 'web-flow' && c.parents?.length === 2;

// The branch holds only our commits, or "Update branch" merges on top that left our files as we wrote them.
// `commits` is every commit that is on the branch and not on the base.
async function onlyOurs(get, head, { commits, files }) {
  if (commits.every(isOurs)) return true;
  const left = new Map(commits.map((c) => [c.sha, c]));
  let commit = left.get(head);
  while (commit && isUpdate(commit)) {
    left.delete(commit.sha);
    // The merged-in side must be on the base already.
    if (left.has(commit.parents[1].sha)) return false;
    commit = left.get(commit.parents[0].sha);
  }
  if (!commit || left.size !== 1 || !isOurs(commit)) return false;
  const ours = (await get(`/commits/${commit.sha}`).catch(() => null))?.files;
  return Array.isArray(ours) && ours.length > 0 && ours.length === files.length
    && ours.every((o) => files.some((f) => f.filename === o.filename && f.status === o.status && f.sha === o.sha));
}

const blobSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');

// The PRs from one of this repo's own branches, not a fork's. `get` answers a path under /repos/{repo}.
async function pullsOf(get, repo, state, branch) {
  const pulls = await get(`/pulls?state=${state}&head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}&per_page=100`);
  if (!Array.isArray(pulls)) throw new Error('GitHub pulls: not a list');
  return pulls.filter((p) => p.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase());
}
export const openPulls = (get, repo, branch = BRANCH) => pullsOf(get, repo, 'open', branch);

// A folder's PR could sit on ringosec/fix, where every folder's PR once went. Returns that PR.
async function sharedBranchPr(get, repo, folder) {
  for (const pr of await openPulls(get, repo)) {
    const files = await get(`/pulls/${pr.number}/files?per_page=100`);
    const folders = lockFolders(files.map((f) => f.filename));
    if (files.length && !folders.length) refuse(`cannot tell which folder ${pr.html_url} is for; merge or close it to resume`);
    if (folders.includes(folder)) return pr;
  }
}

// What the PRs and the branch on GitHub allow, by GET calls only: `stop` when nothing is to be written, else the
// open PR and the branch's commit, if any. Throws Refused when someone else's work is in the way.
async function standing({ rest }, files, { repo, base, baseSha, body, now, major, urgent }) {
  const get = (path) => rest('GET', path);
  const folder = folderOf(files.map(([path]) => path));
  const branch = branchFor(folder, major);
  const shared = !major && folder && await sharedBranchPr(get, repo, folder);
  if (shared) {
    const reason = `#${shared.number} on ${BRANCH} already holds this folder; merge or close it first`;
    return { stop: { result: 'unchanged', reason, number: shared.number, url: shared.html_url } };
  }
  const mine = await openPulls(get, repo, branch);
  const other = mine.find((p) => p.base?.ref !== base) ?? mine[1];
  if (other) refuse(`#${other.number} from ${branch} targets another base branch: ${other.html_url} (close or merge it first)`);
  const pr = mine[0];

  const ref = await rest('GET', `/git/ref/heads/${branch}`, undefined, { missing: true });
  const head = ref?.object?.sha ?? null;
  if ((ref && !head) || (pr && !head)) throw new Error(`GitHub git/ref: no commit for ${branch}`);

  if (head) {
    const diff = await rest('GET', `/compare/${baseSha}...${head}?per_page=100`);
    if (!Array.isArray(diff.commits) || !Array.isArray(diff.files) || diff.commits.length !== diff.total_commits) {
      throw new Error(`GitHub compare: cannot read every commit on ${branch}`);
    }
    // Someone else's commit is only replaced once it was merged: exactly this head, into this base.
    const finished = async () => !pr && (await pullsOf(get, repo, 'closed', branch))
      .some((p) => p.merged_at && p.head.sha === head && p.base?.ref === base);
    if (!await onlyOurs(get, head, diff) && !await finished()) {
      refuse(`${branch} has a commit that is not ours; merge or delete the branch to resume${pr ? `: ${pr.html_url}` : ''}`);
    }
    if (pr) {
      // The root's branch can still hold another folder's PR from an older version.
      const folders = lockFolders(diff.files.map((f) => f.filename));
      if (diff.files.length && (folders.length !== 1 || folders[0] !== folder)) {
        refuse(`the open PR from ${branch} is not for this folder, or its folder cannot be told; merge or close it to resume`);
      }
      const same = diff.files.length === files.length
        && files.every(([path, text]) => diff.files.some((f) => f.filename === path && f.sha === blobSha(text)));
      if (same) return { stop: { result: 'unchanged', reason: 'the open PR already has the same files', number: pr.number, url: pr.html_url } };
      const age = now - Date.parse(pr.created_at);
      if (Number.isNaN(age)) throw new Error('GitHub pulls: no creation date');
      if (urgent) {
        // The urgent run does not wait, but it only adds: the PR may be under review. The check before the tests has no body yet.
        const namesIn = (text) => [...blocked([String(text ?? '')])].map((pair) => pair.slice(0, pair.lastIndexOf('@')));
        const before = namesIn(pr.body), after = namesIn(body);
        if (body !== undefined && (!before.length || before.some((name) => !after.includes(name)))) {
          const reason = before.length ? 'the update would lose an upgrade the open PR has' : 'the open PR does not say which upgrades it has';
          return { stop: { result: 'unchanged', reason, number: pr.number, url: pr.html_url } };
        }
      // Only the single PR says whether it still merges; null means GitHub has not worked it out yet.
      } else if (age < MIN_DAYS * 86_400_000 && (await get(`/pulls/${pr.number}`)).mergeable !== false) {
        return { stop: { result: 'unchanged', reason: `the open PR is under ${MIN_DAYS} days old`, number: pr.number, url: pr.html_url } };
      }
    }
  }

  return { branch, pr, head };
}

async function open({ rest, graphql }, files, { repo, base, baseSha, title, body, now, major, urgent }) {
  const { stop, branch, pr, head } = await standing({ rest }, files, { repo, base, baseSha, body, now, major, urgent });
  if (stop) return stop;
  const fullRef = `refs/heads/${branch}`;

  const { node_id: repositoryId } = await rest('GET', '');
  // Moves refs in one atomic step, and only if each still points where we last saw it.
  const move = (...refUpdates) => graphql(
    'mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }',
    { repositoryId, refUpdates: refUpdates.map(([name, beforeOid, afterOid]) => ({ name, beforeOid, afterOid, force: true })) },
  );

  // Commit on a staging branch first: the branch then changes in one step, or not at all.
  const staging = `${branch}-staging-${now.getTime()}`;
  await rest('POST', '/git/refs', { ref: `refs/heads/${staging}`, sha: baseSha });
  let oid;
  try {
    const data = await graphql(
      'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
      {
        branch: { repositoryNameWithOwner: repo, branchName: staging },
        expectedHeadOid: baseSha,
        message: { headline: headlineFor(title) },
        fileChanges: { additions: files.map(([path, text]) => ({ path, contents: Buffer.from(text).toString('base64') })) },
      },
    );
    oid = data.createCommitOnBranch?.commit?.oid;
    if (!oid) throw new Error('GitHub createCommitOnBranch: no commit id');
    await move([fullRef, head ?? ZERO, oid], [`refs/heads/${staging}`, oid, ZERO]);
  } catch (error) {
    await rest('DELETE', `/git/refs/heads/${staging}`).catch(() => {});
    throw error;
  }

  try {
    const saved = pr
      ? await rest('PATCH', `/pulls/${pr.number}`, { title, body })
      : await rest('POST', '/pulls', { title, body, head: branch, base });
    return pr
      ? { result: 'updated', reason: 'new files for the open PR', number: saved.number, url: saved.html_url }
      : { result: 'opened', reason: 'no open PR on the branch', number: saved.number, url: saved.html_url };
  } catch (error) {
    // After an unclear answer (5xx, timeout) a new PR may exist, and removing its branch would close it.
    const certain = error.status >= 400 && error.status < 500 && !/already exists/i.test(error.message);
    if (pr || certain) {
      await move([fullRef, oid, head ?? ZERO]).catch((undo) => {
        error.message += `. ${branch} could not be put back: ${undo.message}`;
      });
    }
    if (/not permitted to create/i.test(error.message)) {
      error.message += ` ${SETTING} Then open this run and choose Re-run failed jobs, within 7 days: your tests do not run again.`;
    }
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
 * @param {boolean} [input.major] the plan's `major`: its PR has a branch of its own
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
    // A repository rule refused a write to our branch: REST answers 422 or 403, GraphQL has no status.
    if ([403, 422, undefined].includes(error.status) && /repository rule/i.test(error.message)) error.message += ` ${RULE}`;
    throw error;
  }
}

/**
 * The plan job's early look, so no tests run for a PR that open() would not write. Only GET calls.
 *
 * @returns {Promise<{result: 'unchanged'|'refused', reason: string, url?: string}|undefined>} undefined: go on
 */
export async function stopsPr({ api = 'https://api.github.com', fetch = globalThis.fetch, now = new Date(), files, ...input }) {
  try {
    return (await standing(github({ ...input, api, fetch }), Object.entries(files), { ...input, now })).stop;
  } catch (error) {
    if (error instanceof Refused) return { result: 'refused', reason: error.message };
    throw error;
  }
}
