// The bench fails when the scan gets worse. Each test preloads a change to the engine's own rules.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const engine = pathToFileURL(resolve('src/engine.mjs')).href;
const bench = (change) => {
  const preload = change
    ? ['--import', `data:text/javascript,${encodeURIComponent(`import { config } from '${engine}';
        const node = config.find((c) => c.plugins?.['node-security']).plugins['node-security'];
        ${change}`)}`]
    : [];
  return spawnSync(process.execPath, [...preload, 'scripts/bench.mjs'], { encoding: 'utf8', timeout: 300_000 });
};
const fails = (change, line) => {
  const r = bench(change);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, line);
};

test('today matches bench/expected.json', () => {
  const r = bench();
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a default rule turned off fails', () => {
  fails("config.push({ rules: { 'node-security/no-ecb-mode': 'off' } });",
    /FAIL node-security\/no-ecb-mode: not on by default/);
});

test('a rule that flags a safe case fails', () => {
  fails("node.rules['no-ecb-mode'].create = (context) => ({ Program: (at) => context.report({ node: at, message: 'x' }) });",
    /FAIL node-security\/no-ecb-mode: .*false: safe-1\.js safe-2\.js safe-3\.js/);
});

test('a default rule with no cases fails', () => {
  fails("node.rules['bench-new'] = { create: () => ({}) }; config.push({ rules: { 'node-security/bench-new': 'error' } });",
    /FAIL node-security\/bench-new: fewer than 3 vulnerable and 3 safe cases/);
});
