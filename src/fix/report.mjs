// What the weekly fix did in one repository in one month (UTC), as Markdown. Read-only, GitHub REST: it needs
// contents: read and pull-requests: read. scripts/monthly-report.mjs prints it, the plan job adds it once a month.
import { cell } from './body.mjs';
import { askGitHub, isBot, isFixBranch, isMajorBranch, isOurs, isUpdate } from './open.mjs';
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

const created = (repo, pr) => {
  const at = Date.parse(pr.created_at);
  if (Number.isNaN(at)) throw new Error(`GitHub pulls of ${repo}: no creation date`);
  return at;
};
const isWeekly = (repo, pr) => isFixBranch(pr.head?.ref) && pr.head.repo?.full_name?.toLowerCase() === repo.toLowerCase() && isBot(pr.user);

/** Our PRs in `repo`, weekly fixes and major upgrades, opened from `since` up to, not including, `until`. */
export async function weeklyPrs(repo, { since, until = Infinity, ...http }) {
  // Newest first, so older pages of a large repository are not read.
  const old = (page) => Date.parse(page.at(-1)?.created_at) < since;
  return (await getAll(`/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=100`, http, undefined, old)).filter((pr) => {
    const at = created(repo, pr);
    return isWeekly(repo, pr) && at >= since && at < until;
  });
}

// Those a month's report is about: opened in it, or earlier and then merged or closed in it or still open. Newest first.
async function reportedPrs(repo, { since, until, ...http }) {
  // A PR merged or closed in the month was updated since it began, so older pages are not read. One still open may not
  // have been, and is asked for first: one that closes between the two reads is then in the second.
  const old = (page) => Date.parse(page.at(-1)?.updated_at) < since;
  const all = [
    ...await getAll(`/repos/${repo}/pulls?state=open&per_page=100`, http),
    ...await getAll(`/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`, http, undefined, old),
  ];
  return [...new Map(all.map((pr) => [pr.number, pr])).values()].filter((pr) => {
    const at = created(repo, pr);
    const ended = Date.parse(pr.merged_at ?? pr.closed_at);
    return isWeekly(repo, pr) && at < until && (at >= since || pr.state === 'open' || (ended >= since && ended < until));
  }).sort((a, b) => created(repo, b) - created(repo, a));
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

// The packages that the upgrades of a PR also fixed, with their advisories, from that section only and before the test
// output. Each line starts with the name and ends with the links; what is between them may change.
const ADVISORY = String.raw`GHSA(?:-[2-9cfghjmpqrvwx]{4}){3}|MAL-\d{4}-\d{1,10}`;
const ON_THE_WAY = new RegExp(String.raw`^- (${'`'}{1,20}) ?(.{1,220}?) ?\1 .{0,1000}?: ((?:\[(${ADVISORY})\]\(https://osv\.dev/vulnerability/\4\) ?)+)(?:\+(\d{1,4}) more)?\r?$`, 'gm');
function alsoFixedIn(body) {
  const text = body.split('\n## Test run')[0].split('\n## Also fixed by these upgrades')[1]?.split('\n## ')[0] ?? '';
  const found = [...text.matchAll(ON_THE_WAY)];
  return {
    names: found.map((m) => cell(m[2])),
    more: Number(/^- and (\d{1,4}) more packages\r?$/m.exec(text)?.[1] ?? 0),
    ids: found.flatMap((m) => [...m[3].matchAll(/\[([^\]]+)\]/g)].map((x) => x[1])),
    moreIds: found.reduce((sum, m) => sum + Number(m[5] ?? 0), 0),
  };
}

// The advisories a PR fixed: one line each, before the test output, which could hold a copy of such a line, and those
// of the packages it also fixed. Those still open or not in the PR are written in other lines.
function advisoriesOf(body, also) {
  const text = body.split('\n## Test run')[0];
  const ids = [...[...text.matchAll(/^- \[(GHSA(?:-[2-9cfghjmpqrvwx]{4}){3}|MAL-\d{4}-\d{1,10})\]\(https:\/\/osv\.dev\/vulnerability\/\1\), /gm)].map((m) => m[1]), ...also.ids];
  const more = [...text.matchAll(/^- and (\d{1,4}) more advisories\r?$/gm)].reduce((sum, m) => sum + Number(m[1]), also.moreIds);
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
Listed are those opened, merged or closed in this month, and older ones that are still open, each with its outcome today.
`;

/** The report, or undefined for a month with no weekly fix PR to list. `month` is YYYY-MM. Throws on an API error. */
export async function monthlyReport(repo, month, http) {
  const since = Date.parse(`${month}-01T00:00:00Z`);
  const until = new Date(since).setUTCMonth(new Date(since).getUTCMonth() + 1);
  // Read everything before printing, so an API error never leaves a partial report behind.
  const prs = [];
  for (const pr of await reportedPrs(repo, { since, until, ...http })) {
    const also = alsoFixedIn(pr.body ?? '');
    if (!Number.isInteger(pr.number)) throw new Error(`GitHub pulls of ${repo}: no number`);
    prs.push({ number: pr.number, major: isMajorBranch(pr.head.ref), earlier: created(repo, pr) < since && pr.created_at.slice(0, 10), outcome: await outcomeOf(repo, pr, http), packages: packagesOf(pr.body ?? ''),
      also, advisories: advisoriesOf(pr.body ?? '', also), took: Date.parse(pr.merged_at) - Date.parse(pr.created_at) });
  }
  if (!prs.length) return;
  const lines = [];
  const log = (line) => lines.push(line);
  log(heading(repo, month));
  const earlier = prs.filter((p) => p.earlier).length;
  log(`- Opened: ${prs.length - earlier}`);
  if (earlier) log(`- Opened earlier: ${earlier}`);
  const majors = prs.filter((p) => p.major).length;
  if (majors) log(`- Of all these, major upgrades: ${majors}`);
  for (const [key, label] of Object.entries(LABELS)) {
    log(`- ${label[0].toUpperCase()}${label.slice(1)}: ${prs.filter((p) => p.outcome === key).length}`);
  }
  const names = (list) => list.join(', ') || 'not recorded';
  log('\n| Pull request | Outcome | Packages |\n|---|---|---|');
  const link = (p) => `[#${p.number}](https://github.com/${repo}/pull/${p.number})${p.major ? ' (major upgrade)' : ''}`;
  for (const p of prs) log(`| ${link(p)}${p.earlier ? ` (opened ${p.earlier})` : ''} | ${LABELS[p.outcome]} | ${names(p.packages)} |`);
  const merged = prs.filter((p) => ['unedited', 'updated', 'edited'].includes(p.outcome));
  if (!merged.length) return lines.join('\n');
  log(`\nPackages upgraded, as listed in the merged pull requests: ${names([...new Set(merged.flatMap((p) => p.packages))])}`);
  const onTheWay = [...new Set(merged.flatMap((p) => p.also.names))];
  const uncounted = merged.reduce((sum, p) => sum + p.also.more, 0);
  if (onTheWay.length) log(`\nFixed on the way by those upgrades, not upgraded directly: ${onTheWay.join(', ')}${uncounted ? `, +${uncounted} more` : ''}`);
  log('\n### Merged pull requests\n\n| Pull request | Opened to merged | Advisories fixed, as listed in it |\n|---|---|---|');
  for (const p of merged) {
    log(`| ${link(p)}${p.outcome === 'edited' ? ' (merged after edits)' : ''} | ${duration(p.took)} | ${p.advisories.join(' ') || 'not recorded'} |`);
  }
  log(`\nMedian time from opened to merged: ${duration(median(merged.map((p) => p.took)))}`);
  return lines.join('\n');
}
