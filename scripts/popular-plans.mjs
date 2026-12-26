// Before a release: does a small project with one old popular dependency still get a weekly fix plan?
// Usage: node scripts/popular-plans.mjs [list.json]   Live npm and OSV data, so run it by hand, not in CI.
// Installs nothing and runs no package scripts. npm writes each old lockfile as of the project's `before` date.
// Exits 1 if a project gets no plan, 2 if one could not be checked (npm or OSV down). `none` in the list: known to get none.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { planFix } from '../src/fix/plan.mjs';

const run = promisify(execFile);
const AT_ONCE = 4;
const list = process.argv[2] ?? new URL('popular-plans.json', import.meta.url);
const queue = Object.entries(JSON.parse(readFileSync(list, 'utf8')));
const total = queue.length;
const tmp = mkdtempSync(join(tmpdir(), 'popular-plans-'));
const cache = join(tmp, 'cache');
const count = { plan: 0, none: 0, fail: 0, unchecked: 0 };

async function check([name, { dependencies, before, none }], repo) {
  try {
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true, dependencies }, null, 2));
    await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', `--before=${before}`, `--cache=${cache}`],
      { cwd: repo, timeout: 180_000, maxBuffer: 1e8 });
    const { plan, nothing, listed } = await planFix({ repo, cache, registry: process.env.npm_config_registry });
    if (plan) {
      count.plan++;
      return `${name}: ${plan.upgrades.map((u) => `${u.name} ${u.from} → ${u.to}`).join(', ')}`;
    }
    count[none ? 'none' : 'fail']++;
    return `${none ? '' : 'FAIL '}${name}: no plan: ${nothing}${none ? ` (known: ${none})` : ''}${listed.map((p) => `\n    ${p.name} ${p.from} → ${p.to}: ${p.reason}`).join('')}`;
  } catch (error) {
    count.unchecked++;
    const why = /npm (?:error|ERR!) code \w+/.exec(error.stderr)?.[0] ?? error.message.split('\n')[0];
    return `NOT CHECKED ${name}: ${why}`;
  }
}

try {
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) console.log(await check(next, join(tmp, String(queue.length))));
  }));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${count.plan} of ${total} get a plan, ${count.none} known to get none, ${count.fail} failed, ${count.unchecked} not checked`);
process.exitCode = count.unchecked || !total ? 2 : count.fail ? 1 : 0;
