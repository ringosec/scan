#!/usr/bin/env node
// What the weekly fix did in one repository in one month (UTC), as Markdown on stdout. Read-only, GitHub REST.
//   node scripts/monthly-report.mjs --repo owner/name --month 2026-02
// Counted as merge-rate.mjs counts, by the day a PR was opened, but with PRs under 7 days old included.
//
// Exit 0: report printed. Exit 2: bad arguments or an API error, so no report at all.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cell } from '../src/fix/body.mjs';
import { blocked as packagesIn } from '../src/fix/select.mjs';
import { outcomeOf, REPO, weeklyPrs } from './merge-rate.mjs';

const LABELS = { unedited: 'merged unedited', updated: 'merged, updated from base', edited: 'merged after edits', closed: 'closed unmerged', open: 'still open' };

// What was installed, from the comment next to the marker. A PR without it only has the planned version, the lowest fixed one.
function packagesOf(body) {
  const pairs = [...body.matchAll(/<!-- ringosec-installed ([^\n]*?) -->/g)].at(-1)?.[1].split(' ') ?? [];
  const installed = new Map(pairs.map((pair) => pair.split('=')));
  return [...packagesIn([body])].map((planned) => (installed.get(planned)
    ? cell(`${planned.slice(0, planned.lastIndexOf('@'))}@${installed.get(planned)}`) : `${cell(planned)} (lowest fixed version)`));
}

/** Prints the report and returns the exit code. */
export async function run(argv, { fetch = globalThis.fetch, now = new Date(), env = process.env, log = console.log, error = console.error } = {}) {
  try {
    const { values: { repo = '', month = '' } } = parseArgs({ args: argv, options: { repo: { type: 'string' }, month: { type: 'string' } } });
    if (!REPO.test(repo)) throw new Error('--repo must be owner/name');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('--month must be YYYY-MM');
    const since = Date.parse(`${month}-01T00:00:00Z`);
    if (since > now) throw new Error(`${month} has not started`);
    const until = new Date(since).setUTCMonth(new Date(since).getUTCMonth() + 1);
    const http = { fetch, token: env.GITHUB_TOKEN };

    // Read everything before printing, so an API error never leaves a partial report behind.
    const prs = [];
    for (const pr of await weeklyPrs(repo, { since, until, ...http })) {
      if (!Number.isInteger(pr.number)) throw new Error(`GitHub pulls of ${repo}: no number`);
      prs.push({ number: pr.number, outcome: await outcomeOf(repo, pr, http), packages: packagesOf(pr.body ?? '') });
    }
    log(`## Weekly fix, ${month}: ${repo}\n`);
    if (!prs.length) {
      log(`No weekly fix pull request was opened in ${month}.`);
      return 0;
    }
    log(`- Opened: ${prs.length}`);
    for (const [key, label] of Object.entries(LABELS)) {
      log(`- ${label[0].toUpperCase()}${label.slice(1)}: ${prs.filter((p) => p.outcome === key).length}`);
    }
    const names = (list) => list.join(', ') || 'not recorded';
    log('\n| Pull request | Outcome | Packages |\n|---|---|---|');
    for (const p of prs) log(`| [#${p.number}](https://github.com/${repo}/pull/${p.number}) | ${LABELS[p.outcome]} | ${names(p.packages)} |`);
    const merged = prs.filter((p) => ['unedited', 'updated', 'edited'].includes(p.outcome));
    if (merged.length) log(`\nPackages upgraded, as listed in the merged pull requests: ${names([...new Set(merged.flatMap((p) => p.packages))])}`);
    return 0;
  } catch (e) {
    error(`error: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await run(process.argv.slice(2));
}
