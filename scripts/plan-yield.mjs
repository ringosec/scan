// How often the weekly fix has something to offer: runs planFix on copies of local checkouts.
// Usage: node scripts/plan-yield.mjs <repo>... [--min-repos 15]
// Calls OSV and the npm registry only. Writes nothing in the repos. Exits 1 if fewer than --min-repos
// get a plan or a reason from planFix; a repo with no npm lockfile or an error does not count.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { planFix } from '../src/fix/plan.mjs';

const { values, positionals: repos } = parseArgs({ allowPositionals: true, options: { 'min-repos': { type: 'string', default: '1' } } });
const AT_ONCE = 3;
const tmp = mkdtempSync(join(tmpdir(), 'plan-yield-'));
const isFile = (path) => existsSync(path) && lstatSync(path).isFile(); // never follow a link out of the repo

function copy(repo) {
  const to = mkdtempSync(join(tmp, 'repo-'));
  const tracked = execFileSync('git', ['-C', repo, 'ls-files', '-z', '--', 'package.json', '**/package.json', 'package-lock.json', 'npm-shrinkwrap.json'], { encoding: 'utf8', maxBuffer: 1e8 });
  for (const file of new Set([...tracked.split('\0'), 'package-lock.json'])) {
    if (!file || file.split('/').includes('node_modules') || !isFile(join(repo, file))) continue;
    mkdirSync(dirname(join(to, file)), { recursive: true });
    copyFileSync(join(repo, file), join(to, file));
  }
  if (isFile(join(repo, '.npmrc'))) {
    const safe = readFileSync(join(repo, '.npmrc'), 'utf8').split('\n').filter((l) => !/auth|password|username|email|cert|key|token|\$\{/i.test(l));
    writeFileSync(join(to, '.npmrc'), safe.join('\n'));
  }
  return to;
}

async function measure(repo) {
  const name = basename(repo);
  try {
    if (!existsSync(join(repo, 'package-lock.json'))) return { name, result: 'no package-lock.json' };
    const out = await planFix({ repo: copy(repo), cache: join(tmp, 'cache') });
    const { upgrades, listed } = out.plan ?? { upgrades: [], listed: out.listed };
    return { name, counted: true, result: out.nothing ?? 'plan', upgrades, listed };
  } catch (error) {
    return { name, result: `error: ${error.message.split('\n')[0].slice(0, 160)}` };
  }
}

const tally = (keys) => Object.entries(Object.groupBy(keys, (k) => k)).map(([k, all]) => [all.length, k]).sort((a, b) => b[0] - a[0]);
const print = (title, keys) => { console.log(`\n${title}`); for (const [n, k] of tally(keys)) console.log(`${String(n).padStart(5)}  ${k}`); };

const results = [];
const queue = repos.map((r) => resolve(r));
try {
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let repo = queue.shift(); repo; repo = queue.shift()) {
      const r = await measure(repo);
      results.push(r);
      console.log(`${r.name}: ${r.result === 'plan' ? `${r.upgrades.length} upgrades, ${r.listed.length} listed` : r.result}`);
    }
  }));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const counted = results.filter((r) => r.counted);
print('Repos', results.map((r) => (r.result.startsWith('error') ? 'error' : r.result)));
print('Packages left out, by reason', counted.flatMap((r) => r.listed.map((p) => p.reason)));
const planned = counted.filter((r) => r.result === 'plan');
console.log(`\n${planned.length} of ${counted.length} repos get a pull request, ${planned.reduce((n, r) => n + r.upgrades.length, 0)} upgrades in all`);
if (counted.length < Number(values['min-repos'])) {
  console.error(`only ${counted.length} repos gave a plan or a reason`);
  process.exitCode = 1;
}
