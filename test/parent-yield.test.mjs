// scripts/parent-yield.mjs: does a newer parent on the same major let a blocked fix in?
// The real npm CLI against the fake registry and OSV of stub.mjs. No internet.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { measure } from '../scripts/parent-yield.mjs';
import { startStub } from './stub.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'parent-yield-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const vuln = (name, versions, fixed) => ({ id: `GHSA-${name}`, name, versions, summary: 'bad', database_specific: { severity: 'HIGH' }, affected: [{
  package: { ecosystem: 'npm', name }, versions, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed }] }],
}] });

// app -> parent 1.0.0 -> middle -> child 1.0.0 (exact), whose fix is 1.0.1. `newer` holds the parent's later versions.
async function run(newer) {
  const dist = (name, v) => ({ dist: { tarball: `http://127.0.0.1:9/${name}-${v}.tgz`, integrity: `sha512-${Buffer.alloc(64, name + v).toString('base64')}` } });
  const entry = (name, all) => ({ versions: Object.fromEntries(Object.entries(all).map(([v, m]) => [v, { name, version: v, ...dist(name, v), ...m }])) });
  const needs = (dependencies) => ({ dependencies });
  const stub = await startStub({ vulns: [vuln('child', ['1.0.0'], '1.0.1'), vuln('extra', ['2.0.0'], '9.0.0')], packages: {
    parent: entry('parent', { '1.0.0': needs({ middle: '1.0.0' }), ...newer }),
    middle: entry('middle', { '1.0.0': needs({ child: '1.0.0' }), '1.1.0': needs({ child: '^1.0.1' }) }),
    child: entry('child', { '1.0.0': {}, '1.0.1': {} }), extra: entry('extra', { '2.0.0': {} }),
  } });
  try {
    const repo = mkdtempSync(join(tmp, 'repo-')), cache = mkdtempSync(join(tmp, 'cache-'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { parent: '1.0.0' } }));
    await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
      `--registry=${stub.url}`, `--cache=${cache}`], { cwd: repo });
    return await measure({ repo, registry: stub.url, osv: stub.url, cache });
  } finally { await stub.close(); }
}
const fixed = { dependencies: { middle: '1.1.0' } }, same = { dependencies: { middle: '1.0.0' } };
const T = { timeout: 180_000 };

test('a newer parent on the same major that lets the fix in counts as freed', T, async () => {
  assert.deepEqual(await run({ '1.1.0': fixed }), [{ severity: 'HIGH', freed: true }]);
});
test('a newer parent that still blocks it is not freed', T, async () => {
  assert.deepEqual(await run({ '1.1.0': same }), [{ severity: 'HIGH', freed: false }]);
});
test('a parent that lets it in only on the next major is not freed', T, async () => {
  assert.deepEqual(await run({ '2.0.0': fixed }), [{ severity: 'HIGH', freed: false }]);
});
test('a newer parent that brings in another vulnerable package, or is too new, is not freed', T, async () => {
  assert.deepEqual(await run({ '1.1.0': { dependencies: { middle: '1.1.0', extra: '2.0.0' } } }), [{ severity: 'HIGH', freed: false }]);
  assert.deepEqual(await run({ '1.1.0': { ...fixed, age: 2 } }), [{ severity: 'HIGH', freed: false }]);
});
