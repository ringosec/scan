#!/usr/bin/env node
// Does the scan miss an advisory that `npm audit` finds? usage: node scripts/compare-audit.mjs <folder>...
// Each folder's package.json and package-lock.json are copied to a temporary folder: no install, no scripts.
// Compares by package, installed version and GHSA ID; an OSV alias counts as the same advisory.
//
// Exit 0: nothing only npm audit has. Exit 1: something is. Exit 2: a check did not run.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import semver from 'semver'; // through @typescript-eslint/parser; npm audit matches ranges with the same package

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const key = (x) => `${x.package}@${x.version} ${x.id}`;

export async function compareAudit(audit, scan, lock, record) {
  if (!audit?.vulnerabilities) throw new Error(`npm audit did not run: ${audit?.error?.summary ?? 'no result'}`);
  if (!scan?.dependencies?.ran) throw new Error('ringosec did not check the dependencies');
  const theirs = new Map();
  for (const { via, nodes } of Object.values(audit.vulnerabilities)) {
    for (const v of via.filter((x) => typeof x === 'object')) { // a string names another entry: a parent package
      for (const node of nodes) {
        const { version } = lock.packages[node] ?? {};
        if (!semver.satisfies(version, v.range, { includePrerelease: true, loose: true })) continue;
        const item = { package: v.name, version, id: v.url.split('/').pop() };
        theirs.set(key(item), item);
      }
    }
  }
  const ours = new Map(scan.dependencies.advisories.map((x) => [key(x), x]));
  const both = [];
  const npm = [];
  for (const [k, item] of theirs) {
    if (ours.delete(k)) { both.push(item); continue; }
    const osv = await record(item.id);
    const alias = (osv.aliases ?? []).map((id) => key({ ...item, id })).find((a) => ours.has(a));
    if (alias) { ours.delete(alias); both.push(item); } else npm.push({ ...item, osv });
  }
  return { both, npm, ringo: [...ours.values()] };
}

const why = (item) => {
  if (item.osv.withdrawn) return `withdrawn ${item.osv.withdrawn.slice(0, 10)}`;
  const ranges = (item.osv.affected ?? []).filter((a) => a.package?.name === item.package)
    .flatMap((a) => a.ranges ?? []).map((r) => r.events.map((e) => Object.entries(e)[0].join(' ')).join(', '));
  return ranges.length ? `OSV range: ${ranges.join('; ')}` : 'no range for this package in OSV';
};

export function report(results) {
  const all = (name) => results.flatMap((r) => r[name]);
  const lines = [`both ${all('both').length}, only npm audit ${all('npm').length}, only Ringo ${all('ringo').length}`];
  for (const item of all('npm')) lines.push(`only npm audit: ${key(item)} (${why(item)})`);
  for (const item of all('ringo')) lines.push(`only Ringo: ${key(item)}`);
  return { exit: all('npm').length ? 1 : 0, text: lines.join('\n') };
}

async function osvRecord(id) {
  const response = await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return {};
  if (!response.ok) throw new Error(`OSV ${id}: HTTP ${response.status}`);
  return response.json();
}

function json(what, command, args, cwd) {
  const { stdout } = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 300_000 });
  try { return JSON.parse(stdout); } catch { throw new Error(`${what} gave no JSON`); }
}

async function compareFolder(folder) {
  const dir = mkdtempSync(join(tmpdir(), 'compare-audit-'));
  try {
    for (const f of ['package.json', 'package-lock.json']) copyFileSync(join(resolve(folder), f), join(dir, f));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    return await compareAudit(
      json('npm audit', 'npm', ['audit', '--json', '--package-lock-only', '--ignore-scripts'], dir),
      json('ringosec', process.execPath, [CLI, 'scan', dir, '--json'], dir),
      JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')),
      osvRecord,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const folders = process.argv.slice(2);
    if (!folders.length) throw new Error('usage: node scripts/compare-audit.mjs <folder>...');
    const results = [];
    for (const folder of folders) {
      results.push(await compareFolder(folder));
      console.log(`${folder}: ${report([results.at(-1)]).text}`);
    }
    const { exit, text } = report(results);
    console.log(`\n${results.length} folder(s): ${text.split('\n')[0]}`);
    process.exitCode = exit;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
