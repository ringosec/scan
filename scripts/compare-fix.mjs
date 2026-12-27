// How many advisories does our weekly plan clear, next to `npm audit fix`, which every npm user has for free?
// Usage: node scripts/compare-fix.mjs [list.json] [project]...   Live npm and OSV data, so run it by hand, not in CI.
// Installs nothing and runs no package scripts. `npm audit` counts both sides, by package and GHSA ID.
// Exits 2 if a project could not be checked (npm or OSV down). It never fails because npm does better: read the numbers.
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planFix } from '../src/fix/plan.mjs';

const AT_ONCE = 2;
const MINUTES = 5; // for each npm call, and for our plan
const args = process.argv.slice(2);
const list = args[0]?.endsWith('.json') ? args.shift() : new URL('popular-plans.json', import.meta.url);
const projects = JSON.parse(readFileSync(list, 'utf8'));
const queue = args.length ? args : Object.keys(projects);
const tmp = mkdtempSync(join(tmpdir(), 'compare-fix-'));
const cache = join(tmp, 'cache');

// npm audit exits 1 when it finds something, so only its JSON says whether it ran.
const npm = (cwd, ...command) => new Promise((ok, fail) => {
  execFile('npm', [...command, '--json', '--package-lock-only', '--ignore-scripts', '--no-fund', `--cache=${cache}`],
    { cwd, timeout: MINUTES * 60_000, maxBuffer: 1e8 }, (error, stdout) => {
      let out;
      try { out = JSON.parse(stdout); } catch { /* no JSON: killed, or npm broke */ }
      if (!out || out.error || error?.killed) fail(new Error(`npm ${command.slice(0, 2).join(' ')}: ${error?.killed ? 'out of time' : out?.error?.code || out?.error?.summary || out?.message || 'no result'}`));
      else ok(out);
    });
});

async function audit(cwd) {
  const { vulnerabilities } = await npm(cwd, 'audit');
  if (!vulnerabilities) throw new Error('npm audit gave no result');
  // A string in `via` names a parent package, not an advisory.
  return new Map(Object.values(vulnerabilities).flatMap((v) => v.via).filter((v) => typeof v === 'object')
    .map((v) => [`${v.name} ${v.url.split('/').pop()}`, v.name]));
}

const without = (a, b) => [...a.keys()].filter((key) => !b.has(key));

async function compare(name, dir) {
  const { dependencies, before: day } = projects[name] ?? {};
  if (!dependencies) throw new Error('not in the list');
  const [old, theirs, ours] = ['old', 'npm', 'ours'].map((d) => join(dir, d));
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true, dependencies }, null, 2));
  await npm(old, 'install', '--no-audit', `--before=${day}`);
  for (const copy of [theirs, ours]) cpSync(old, copy, { recursive: true });
  const before = await audit(old);

  // Without this check, an audit that failed inside `npm audit fix` would look like "npm clears nothing".
  if (!(await npm(theirs, 'audit', 'fix')).audit?.vulnerabilities) throw new Error('npm audit fix gave no audit result');
  const { plan, nothing, listed } = await planFix({ repo: ours, cache, registry: process.env.npm_config_registry, minutes: MINUTES });
  for (const [file, content] of Object.entries(plan?.group ?? {})) writeFileSync(join(ours, file), content);

  const [afterNpm, afterOurs] = [await audit(theirs), await audit(ours)];
  const reasons = new Map((plan?.listed ?? listed).map((p) => [p.name, p.reason]));
  // Left open by an upgrade of ours: the PR names these too.
  for (const u of plan?.upgrades ?? []) for (const a of u.open ?? []) {
    reasons.set(`${u.name} ${a.id}`, a.ownAdvisory ? 'upgraded, but the version that fixes it has its own advisory'
      : a.tooNew ? 'upgraded, but the version that fixes it is too new' : 'upgraded, but still open');
  }
  return {
    name, before: before.size,
    npm: { clears: without(before, afterNpm).length, adds: without(afterNpm, before).length },
    ours: { clears: without(before, afterOurs).length, adds: without(afterOurs, before).length },
    missed: without(before, afterNpm).filter((key) => afterOurs.has(key)).map((key) => reasons.get(key) ?? reasons.get(before.get(key)) ?? nothing ?? 'not in our plan or its list'),
  };
}

const side = ({ clears, adds }, zero) => `clears ${clears}${adds || zero ? ` and adds ${adds}` : ''}`;
const results = [];
let unchecked = 0;
try {
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      try {
        const r = await compare(name, join(tmp, `project-${queue.length}`));
        results.push(r);
        console.log(`${name}: ${r.before} before, npm audit fix ${side(r.npm)}, our plan ${side(r.ours)}`);
      } catch (error) {
        unchecked++;
        console.log(`NOT CHECKED ${name}: ${error.message.split('\n')[0]}`);
      }
    }
  }));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const sum = (pick) => results.reduce((n, r) => n + pick(r), 0);
const total = (who) => side({ clears: sum((r) => r[who].clears), adds: sum((r) => r[who].adds) }, true);
console.log(`\n${results.length} projects, ${sum((r) => r.before)} before: npm audit fix ${total('npm')}, our plan ${total('ours')}`);
if (unchecked) console.log(`${unchecked} not checked`);
const missed = Object.entries(Object.groupBy(results.flatMap((r) => r.missed), (reason) => reason)).sort((a, b) => b[1].length - a[1].length);
if (missed.length) console.log(`\nCleared only by npm audit fix, by our reason:\n${missed.map(([reason, all]) => `${String(all.length).padStart(5)}  ${reason}`).join('\n')}`);
console.log('\nOur plan: at most 5 packages, versions at least 7 days old, no major upgrades. Tests are not part of this comparison.');
process.exitCode = unchecked || !results.length ? 2 : 0;
