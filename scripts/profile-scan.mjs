#!/usr/bin/env node
// Where a scan's time goes. Measures only: runs src/engine.mjs as it is, with ESLint's `stats: true` switched on.
// usage: node scripts/profile-scan.mjs <repo> [--min <percent explained, default 80>]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals: [repo] } = parseArgs({ allowPositionals: true, options: { min: { type: 'string', default: '80' } } });
const min = Number(values.min);
if (!repo || !Number.isFinite(min)) {
  console.error('usage: node scripts/profile-scan.mjs <repo> [--min <percent>]');
  process.exit(2);
}
const dir = resolve(repo);

let parse = 0;
const rules = {};
const t0 = performance.now();
// Swapped in before engine.mjs is imported, so its `new ESLint(...)` collects stats without a change in src/.
const eslint = createRequire(import.meta.url)('eslint');
eslint.ESLint = class extends eslint.ESLint {
  constructor(options) { super({ ...options, stats: true }); }
  async lintFiles(patterns) {
    const results = await super.lintFiles(patterns);
    for (const r of results) {
      for (const pass of r.stats?.times.passes ?? []) {
        parse += pass.parse?.total ?? 0;
        for (const [id, t] of Object.entries(pass.rules ?? {})) rules[id] = (rules[id] ?? 0) + t.total;
      }
    }
    return results;
  }
};
const { listFiles, scan } = await import('../src/engine.mjs');
const load = performance.now() - t0;

let t = performance.now();
const { files, skipped } = listFiles(dir);
const discovery = performance.now() - t;

// ESLint reads inside lintFiles, where reads overlap linting. This extra pass shows what reading costs; it is not
// part of a scan, so it is left out of the total and out of the explained share.
t = performance.now();
let bytes = 0;
for (const f of files) {
  try { bytes += readFileSync(join(dir, f)).length; } catch { /* listed by git, gone from disk */ }
}
const read = performance.now() - t;

const r = await scan(dir, files, 1); // one thread: workers would load their own ESLint, without the stats
const total = performance.now() - t0 - read;

const ruleList = Object.entries(rules).sort((a, b) => b[1] - a[1]);
const ruleTotal = ruleList.reduce((n, [, ms]) => n + ms, 0);
const explained = (100 * (load + discovery + parse + ruleTotal)) / total;
const row = (name, ms) => console.log(`  ${name.padEnd(56)} ${ms.toFixed(0).padStart(7)} ms  ${((100 * ms) / total).toFixed(1).padStart(5)}%`);

console.log(`${dir}: ${files.length} files (${(bytes / 1e6).toFixed(1)} MB), ${skipped} skipped; ${r.linted} linted, ${r.findings.length} findings, ${r.parseErrors} parse errors, ${r.crashes.length} crashes`);
row('total', total);
row('load ESLint, parser and plugins', load);
row('file discovery (git ls-files)', discovery);
row('parse and scope analysis', parse);
row(`rules (${ruleList.length})`, ruleTotal);
row('unexplained (file reads, traversal, config, GC)', total - (total * explained) / 100);
console.log(`  reading every file once, apart from the scan: ${read.toFixed(0)} ms`);
console.log('ten slowest rules:');
for (const [id, ms] of ruleList.slice(0, 10)) row(id, ms);
console.log(`explained: ${explained.toFixed(1)}% (needs ${min}%)`);
if (explained < min) process.exitCode = 1;
