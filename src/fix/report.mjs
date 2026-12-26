// What the weekly fix did in one repository in one month (UTC), as Markdown. Read-only, GitHub REST: it needs
// contents: read and pull-requests: read. scripts/monthly-report.mjs prints it, the plan job adds it once a month.
import { cell } from './body.mjs';
import { askGitHub, isBot, isFixBranch, isOurs, isUpdate } from './open.mjs';
import { blocked as packagesIn } from './select.mjs';

const API = 'https://api.github.com';
export const REPO = /^[\w-][\w.-]*\/[\w.-]+$/;

async function getAll(path, { fetch, token, signal }, pick = (value) => value, last = () => false) {
  const items = [];
  for (let url = `${API}${path}`; url;) {
    const what = `GitHub GET ${url}`;
    let response, text, value;
    try {
      ({ response, text } = await askGitHub(fetch, url, {
        method: 'GET',
        signal,
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'ringosec',
          ...(token && { authorization: `Bearer ${token}` }),
        },
      }));
      value = JSON.parse(text);
      if (response.ok) value = pick(value);
    } catch (error) {
      throw new Error(`${what} failed: ${response?.status ?? ''} ${token ? error.message.replaceAll(token, '***') : error.message}`);
    }
    if (!response.ok || !Array.isArray(value)) throw new Error(`${what}: ${response.status} ${value?.message ?? 'not a list'}`);
    items.push(...value);
    if (last(value)) break;
    url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
    if (url && !url.startsWith(`${API}/`)) throw new Error(`${what}: the next page is not on ${API}`);
  }
  return items;
}

/** Our weekly fix PRs in `repo`, opened from `since` up to, not including, `until`. */
export async function weeklyPrs(repo, { since, until = Infinity, ...http }) {
  // Newest first, so older pages of a large repository are not read.
  const old = (page) => Date.parse(page.at(-1)?.created_at) < since;
  return (await getAll(`/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=100`, http, undefined, old)).filter((pr) => {
    const created = Date.parse(pr.created_at);
    if (Number.isNaN(created)) throw new Error(`GitHub pulls of ${repo}: no creation date`);
    return isFixBranch(pr.head?.ref) && pr.head.repo?.full_name?.toLowerCase() === repo.toLowerCase() && isBot(pr.user)
      && created >= since && created < until;
  });
}

// The added and removed lines, without the places and the lines around them. Undefined if GitHub left the patch out.
const changed = (file) => file.patch?.split('\n').filter((l) => /^[+-]/.test(l)).join('\n');

function filesOutcome(ours, final) {
  const before = new Map(ours.map((f) => [f.filename, f]));
  let same = ours.length > 0 && ours.length === final.length;
  for (const file of final) {
    const our = before.get(file.filename);
    if (!our) return 'edited';
    if (our.sha && our.sha === file.sha && our.status === file.status) continue;
    same = false;
    const [a, b] = [changed(our), changed(file)];
    if (a !== undefined && b !== undefined && a !== b) return 'edited';
  }
  return same ? 'unedited' : 'updated';
}

/** What happened to one of them: 'unedited', 'updated' (from base, see the top), 'edited', 'closed' or 'open'. */
export async function outcomeOf(repo, pr, http) {
  if (!pr.merged_at) return pr.state === 'open' ? 'open' : 'closed';
  const commits = await getAll(`/repos/${repo}/pulls/${pr.number}/commits?per_page=100`, http);
  const [first, ...rest] = commits;
  if (!first || !isOurs(first) || !rest.every(isUpdate)) return 'edited';
  if (!rest.length) return 'unedited';
  return filesOutcome(
    await getAll(`/repos/${repo}/commits/${first.sha}?per_page=100`, http, (value) => value?.files),
    await getAll(`/repos/${repo}/pulls/${pr.number}/files?per_page=100`, http),
  );
}

const LABELS = { unedited: 'merged unedited', updated: 'merged, updated from base', edited: 'merged after edits', closed: 'closed unmerged', open: 'still open' };

// What was installed, from the comment next to the marker. A PR without it only has the planned version, the lowest fixed one.
function packagesOf(body) {
  const pairs = [...body.matchAll(/<!-- ringosec-installed ([^\n]*?) -->/g)].at(-1)?.[1].split(' ') ?? [];
  const installed = new Map(pairs.map((pair) => pair.split('=')));
  return [...packagesIn([body])].map((planned) => (installed.get(planned)
    ? cell(`${planned.slice(0, planned.lastIndexOf('@'))}@${installed.get(planned)}`) : `${cell(planned)} (lowest fixed version)`));
}

// The advisories a PR fixed: one line each, before the test output, which could hold a copy of such a line.
// Those still open or not in the PR are written in other lines.
function advisoriesOf(body) {
  const text = body.split('\n## Test run')[0];
  const ids = [...text.matchAll(/^- \[(GHSA(?:-[2-9cfghjmpqrvwx]{4}){3}|MAL-\d{4}-\d{1,10})\]\(https:\/\/osv\.dev\/vulnerability\/\1\), /gm)].map((m) => m[1]);
  const more = [...text.matchAll(/^- and (\d{1,4}) more advisories\r?$/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
  return [...[...new Set(ids)].map((id) => `[${cell(id)}](https://${id.startsWith('MAL-') ? 'osv.dev/vulnerability' : 'github.com/advisories'}/${id})`), ...(more ? [`+${more} more`] : [])];
}

const DAY = 86_400_000;
function duration(ms) {
  const days = Math.round(ms / DAY * 10) / 10;
  return ms < DAY ? 'under 1 day' : `${days} ${days === 1 ? 'day' : 'days'}`;
}
function median(list) {
  const sorted = list.toSorted((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

export const heading = (repo, month) => `## Weekly fix, ${month}: ${repo}

This covers every weekly fix pull request in the repository, not every open advisory in it.
`;

/** The report, or undefined for a month without weekly fix PRs. `month` is YYYY-MM. Throws on an API error. */
export async function monthlyReport(repo, month, http) {
  const since = Date.parse(`${month}-01T00:00:00Z`);
  const until = new Date(since).setUTCMonth(new Date(since).getUTCMonth() + 1);
  // Read everything before printing, so an API error never leaves a partial report behind.
  const prs = [];
  for (const pr of await weeklyPrs(repo, { since, until, ...http })) {
    if (!Number.isInteger(pr.number)) throw new Error(`GitHub pulls of ${repo}: no number`);
    prs.push({ number: pr.number, outcome: await outcomeOf(repo, pr, http), packages: packagesOf(pr.body ?? ''),
      advisories: advisoriesOf(pr.body ?? ''), took: Date.parse(pr.merged_at) - Date.parse(pr.created_at) });
  }
  if (!prs.length) return;
  const lines = [];
  const log = (line) => lines.push(line);
  log(heading(repo, month));
  log(`- Opened: ${prs.length}`);
  for (const [key, label] of Object.entries(LABELS)) {
    log(`- ${label[0].toUpperCase()}${label.slice(1)}: ${prs.filter((p) => p.outcome === key).length}`);
  }
  const names = (list) => list.join(', ') || 'not recorded';
  log('\n| Pull request | Outcome | Packages |\n|---|---|---|');
  for (const p of prs) log(`| [#${p.number}](https://github.com/${repo}/pull/${p.number}) | ${LABELS[p.outcome]} | ${names(p.packages)} |`);
  const merged = prs.filter((p) => ['unedited', 'updated', 'edited'].includes(p.outcome));
  if (!merged.length) return lines.join('\n');
  log(`\nPackages upgraded, as listed in the merged pull requests: ${names([...new Set(merged.flatMap((p) => p.packages))])}`);
  log('\n### Merged pull requests\n\n| Pull request | Opened to merged | Advisories fixed, as listed in it |\n|---|---|---|');
  for (const p of merged) {
    log(`| [#${p.number}](https://github.com/${repo}/pull/${p.number})${p.outcome === 'edited' ? ' (merged after edits)' : ''} | ${duration(p.took)} | ${p.advisories.join(' ') || 'not recorded'} |`);
  }
  log(`\nMedian time from opened to merged: ${duration(median(merged.map((p) => p.took)))}`);
  return lines.join('\n');
}
