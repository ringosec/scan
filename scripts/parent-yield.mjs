// How often a newer parent package would free a fix that "a parent's version range blocks".
// Usage: node scripts/parent-yield.mjs <repo>... [--min-repos 15]
// Works on copies, calls OSV and the npm registry only, and prints totals without repo names.
// Exits 1 if fewer than --min-repos repos could be planned.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { planFix } from '../src/fix/plan.mjs';
import { olderCopies, resolveUpgrades } from '../src/fix/resolve.mjs';
import { compare, isMajor } from '../src/fix/select.mjs';
import { copy } from './copy-repo.mjs';

const BLOCKED = "a parent's version range blocks the fixed version";
const AT_ONCE = 3;
const OLD_ENOUGH = 7 * 86_400_000;
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];

// The direct dependencies whose tree holds a copy of `name` below `target`: [{ name, version }].
function parentsOf(packages, name, target) {
  const find = (from, dep) => {
    for (let at = from; ; at = at.slice(0, Math.max(at.lastIndexOf('/node_modules/'), 0))) {
      const key = `${at ? `${at}/` : ''}node_modules/${dep}`;
      if (packages[key]) return packages[key].link ? packages[key].resolved : key;
      if (!at) return undefined;
    }
  };
  const isOld = (key) => key.endsWith(`node_modules/${name}`) && olderCopies({ [key]: { ...packages[key], inBundle: false } }, name, target).length > 0;
  const found = new Map();
  for (const root of Object.keys(packages).filter((k) => !k.includes('node_modules/'))) {
    for (const dep of SECTIONS.flatMap((s) => Object.keys(packages[root][s] ?? {}))) {
      const top = find(root, dep);
      if (!top?.includes('node_modules/')) continue; // a workspace: its own dependencies are walked as a root
      const seen = new Set([top]);
      for (const key of seen) { // grows while it is walked
        if (key !== top && isOld(key)) { found.set(dep, packages[top].version); break; }
        const e = packages[key];
        for (const d of Object.keys({ ...e?.dependencies, ...e?.optionalDependencies, ...e?.peerDependencies })) {
          const next = find(key, d);
          if (next) seen.add(next);
        }
      }
    }
  }
  return [...found].map(([dep, version]) => ({ name: dep, version }));
}

// The newest release on the same major that is at least 7 days old, or undefined when that is the installed one.
async function newer({ name, version }, registry) {
  const res = await fetch(`${registry}/${name.replace('/', '%2f')}`);
  if (!res.ok) throw new Error(`the registry answered ${res.status}`);
  const { versions, time } = await res.json();
  return Object.keys(versions).filter((v) => !v.includes('-') && !versions[v].deprecated && !isMajor(version, v)
    && compare(v, version) > 0 && Date.now() - Date.parse(time[v]) >= OLD_ENOUGH).sort(compare).at(-1);
}

/** Every package of `repo` that a parent blocks: [{ severity, freed }]. `repo` is a copy; it is not changed. */
export async function measure({ repo, registry = 'https://registry.npmjs.org', ...where }) {
  const out = await planFix({ repo, registry, ...where });
  const { packages } = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8'));
  const rows = [];
  for (const { name, to, severity, reason } of (out.plan ?? out).listed) {
    if (reason !== BLOCKED) continue;
    const moves = [];
    for (const parent of parentsOf(packages, name, to)) {
      const target = await newer(parent, registry);
      if (target) moves.push({ name: parent.name, target, direct: true });
    }
    // The product's own resolver decides, so its rules on advisories, peers and release age hold here too.
    const tried = moves.length && await resolveUpgrades({ repo, registry, ...where, upgrades: [...moves, { name, target: to, direct: false }] });
    rows.push({ severity, freed: !!tried && tried.upgraded.some((u) => u.name === name) });
  }
  return rows;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'min-repos': { type: 'string', default: '1' } } });
  const tmp = mkdtempSync(join(tmpdir(), 'parent-yield-'));
  const queue = positionals.map((r) => resolve(r)), counted = [];
  let failed = 0;
  try {
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let repo = queue.shift(); repo; repo = queue.shift()) {
        try {
          if (!existsSync(join(repo, 'package-lock.json'))) throw new Error('no package-lock.json');
          counted.push(await measure({ repo: copy(repo, tmp), cache: join(tmp, 'cache') }));
        } catch (error) {
          failed += 1;
          console.error(`not counted: ${error.message.split('\n')[0].slice(0, 160)}`);
        }
      }
    }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const rows = counted.flat(), freed = rows.filter((r) => r.freed);
  console.log(JSON.stringify({
    repos: counted.length, notCounted: failed, reposWithBlocked: counted.filter((r) => r.length).length,
    blocked: rows.length, freed: freed.length, freedBySeverity: Object.fromEntries(Object.entries(Object.groupBy(freed, (r) => r.severity)).map(([k, v]) => [k, v.length])),
  }));
  if (counted.length < Number(values['min-repos'])) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
