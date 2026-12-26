#!/usr/bin/env node
// What the weekly fix did in one repository in one month (UTC), as Markdown on stdout. Read-only, GitHub REST.
//   node scripts/monthly-report.mjs --repo owner/name --month 2026-02
// Counted as merge-rate.mjs counts, by the day a PR was opened, but with PRs under 7 days old included.
//
// Exit 0: report printed. Exit 2: bad arguments or an API error, so no report at all.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { heading, monthlyReport, REPO } from '../src/fix/report.mjs';

/** Prints the report and returns the exit code. */
export async function run(argv, { fetch = globalThis.fetch, now = new Date(), env = process.env, log = console.log, error = console.error } = {}) {
  try {
    const { values: { repo = '', month = '' } } = parseArgs({ args: argv, options: { repo: { type: 'string' }, month: { type: 'string' } } });
    if (!REPO.test(repo)) throw new Error('--repo must be owner/name');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('--month must be YYYY-MM');
    if (Date.parse(`${month}-01T00:00:00Z`) > now) throw new Error(`${month} has not started`);
    log(await monthlyReport(repo, month, { fetch, token: env.GITHUB_TOKEN }) ?? `${heading(repo, month)}\nNo weekly fix pull request was opened in ${month}.`);
    return 0;
  } catch (e) {
    error(`error: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await run(process.argv.slice(2));
}
