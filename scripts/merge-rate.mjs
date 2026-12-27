#!/usr/bin/env node
// Step 4 proof: how many of the weekly fix PRs were merged unedited. Read-only, GitHub REST.
//
// A PR counts when our bot opened it from ringosec/fix or a folder's branch in that repo, inside the window.
// A major upgrade PR (ringosec/major) is not a weekly one: it is counted apart and changes neither n nor the 3 repos.
// "Merged unedited" means its only commit is ours, or the others are "Update branch" clicks that left our change as
// it was. If GitHub cannot show that it did, the PR is "updated from base": in n, but not in the rate's top number.
// Any other merge is "after edits".
// n, the denominator, is every counted PR at least 7 days old. Younger ones are left out whatever happened to
// them: counting quick merges but not PRs still waiting would raise the rate. A repo counts towards the 3 only
// if it adds to n.
//
// Exit 0: bar met. Exit 1: bar not met. Exit 2: bad arguments or an API error, so no rate at all.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isMajorBranch } from '../src/fix/open.mjs';
import { outcomeOf, REPO, weeklyPrs } from '../src/fix/report.mjs';

const DAY = 86_400_000;
const MIN_REPOS = 3;

async function measure(repo, { since, now, ...http }) {
  const counts = { opened: 0, unedited: 0, updated: 0, edited: 0, closed: 0, open: 0, young: 0, n: 0, major: 0 };
  for (const pr of await weeklyPrs(repo, { since, ...http })) {
    if (isMajorBranch(pr.head.ref)) {
      counts.major += 1;
      continue;
    }
    counts.opened += 1;
    if (now - Date.parse(pr.created_at) < 7 * DAY) {
      counts.young += 1;
      continue;
    }
    counts[await outcomeOf(repo, pr, http)] += 1;
    counts.n += 1;
  }
  return counts;
}

function options(argv) {
  const names = ['repos', 'weeks', 'min-n', 'min-rate'];
  const { values } = parseArgs({ args: argv, options: Object.fromEntries(names.map((k) => [k, { type: 'string' }])) });
  const number = (name, valid, kind) => {
    const value = Number(values[name]);
    if (!valid(value)) throw new Error(`--${name} must be ${kind}`);
    return value;
  };
  const whole = (v) => Number.isInteger(v) && v > 0;
  if (!values.repos) throw new Error('--repos <file.json> is required');
  const repos = JSON.parse(readFileSync(values.repos, 'utf8'));
  if (!Array.isArray(repos) || !repos.every((r) => typeof r === 'string' && REPO.test(r))) {
    throw new Error(`${values.repos} must be a list of "owner/name" strings`);
  }
  if (new Set(repos.map((r) => r.toLowerCase())).size !== repos.length) throw new Error(`${values.repos} names a repository twice`);
  return {
    file: values.repos,
    repos,
    weeks: number('weeks', whole, 'a whole number above 0'),
    minN: number('min-n', whole, 'a whole number above 0'),
    minRate: number('min-rate', (v) => v > 0 && v <= 1, 'above 0 and at most 1'),
  };
}

const updated = (c) => (c.updated ? `, updated from base ${c.updated}` : '');
const line = (name, c) => `${name}: opened ${c.opened}, merged unedited ${c.unedited}, merged after edits ${c.edited}, `
  + `closed unmerged ${c.closed}, still open ${c.open}, under 7 days ${c.young}, n ${c.n}${updated(c)}${c.major ? `, major upgrades (not in n) ${c.major}` : ''}`;

/** Prints the counts and returns the exit code. */
export async function run(argv, { fetch = globalThis.fetch, now = new Date(), env = process.env, log = console.log, error = console.error } = {}) {
  try {
    const { file, repos, weeks, minN, minRate } = options(argv);
    if (!repos.length) {
      error(`FAIL: ${file} lists no repositories, so there is nothing to measure`);
      return 1;
    }
    // Read everything before printing, so an API error never leaves a partial result behind.
    const results = [];
    for (const repo of repos) {
      results.push([repo, await measure(repo, { since: now - weeks * 7 * DAY, now, fetch, token: env.GITHUB_TOKEN })]);
    }
    const total = {};
    for (const [repo, counts] of results) {
      log(line(repo, counts));
      for (const [key, value] of Object.entries(counts)) total[key] = (total[key] ?? 0) + value;
    }
    log(line('total', total));
    const rate = total.unedited / total.n;
    log(`rate: ${total.n ? `${total.unedited}/${total.n} = ${(rate * 100).toFixed(1)}%` : 'none, n is 0'}${updated(total)}`);

    const withPrs = results.filter(([, c]) => c.n).length;
    const failed = [
      withPrs < MIN_REPOS && `${withPrs} repos have PRs, need ${MIN_REPOS}`,
      total.n < minN && `n ${total.n} is under --min-n ${minN}`,
      total.n && rate < minRate && `rate ${rate} is under --min-rate ${minRate}`,
    ].filter(Boolean);
    for (const reason of failed) error(`FAIL: ${reason}`);
    if (failed.length) return 1;
    log('PASS');
    return 0;
  } catch (e) {
    error(`error: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await run(process.argv.slice(2));
}
