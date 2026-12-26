// An upgrade left out for a package it brings in: the line says what it would fix and what it would add.
// The real npm CLI against the fake registry and OSV of stub.mjs. No internet.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';
import { startStub } from './stub.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'brings-in-text-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

// `fixed` null: no version fixes it.
const vuln = (id, name, versions, fixed) => ({ id, name, versions, summary: 'bad', database_specific: { severity: 'HIGH' }, affected: [{
  package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, ...(fixed ? [{ fixed }] : [])] }],
}] });
const A = vuln('GHSA-a', 'lib', ['1.0.0'], '1.0.1');
const B = vuln('GHSA-b', 'lib', ['1.0.0'], '1.0.1');
const OPEN = vuln('GHSA-open', 'lib', ['1.0.0', '1.0.1', '1.1.0'], null);
const added = (name, id = `GHSA-${name}`) => vuln(id, name, ['2.0.0'], null);
const needs = (...names) => ({ dependencies: Object.fromEntries(names.map((n) => [n, '2.0.0'])) });

// `lib` 1.0.0 is installed and 1.0.1 is its lowest fixed version, which brings in `brought`.
async function plan({ vulns, brought = ['extra'], later = {} }) {
  const entry = (name, all) => ({ versions: Object.fromEntries(Object.entries(all).map(([v, m]) => [v, {
    name, version: v, ...m, dist: { tarball: `http://127.0.0.1:9/${name}-${v}.tgz`, integrity: `sha512-${Buffer.alloc(64, name + v).toString('base64')}` },
  }])) });
  const stub = await startStub({ vulns, packages: {
    lib: entry('lib', { '1.0.0': {}, '1.0.1': needs(...brought), ...later }),
    ...Object.fromEntries(brought.map((n) => [n, entry(n, { '2.0.0': {} })])),
  } });
  try {
    const repo = mkdtempSync(join(tmp, 'repo-')), cache = () => mkdtempSync(join(tmp, 'cache-'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lib: '1.0.0' } }));
    await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
      `--registry=${stub.url}`, `--cache=${cache()}`], { cwd: repo });
    return await planFix({ repo, registry: stub.url, osv: stub.url, cache: cache() });
  } finally { await stub.close(); }
}
const reason = async (input) => {
  const out = await plan(input);
  assert.equal(out.plan, undefined);
  return out.listed.find((p) => p.name === 'lib').reason;
};
const T = { timeout: 180_000 };

test('it says how many advisories the upgrade fixes and what it brings in', T, async () => {
  assert.equal(await reason({ vulns: [A, B, added('extra')] }),
    '1.0.1 would fix 2 advisories but bring in extra 2.0.0, which has GHSA-extra, so it is left out. Your call.');
});

test('an advisory that stays open is not counted as fixed', T, async () => {
  assert.equal(await reason({ vulns: [A, OPEN, added('extra')] }),
    '1.0.1 would fix 1 advisory but bring in extra 2.0.0, which has GHSA-extra, so it is left out. Your call.');
});

test('more than three packages brought in are counted', T, async () => {
  const brought = ['v', 'w', 'x', 'y', 'z'];
  assert.equal(await reason({ brought, vulns: [A, ...brought.map((n) => added(n))] }),
    '1.0.1 would fix 1 advisory but bring in v 2.0.0 (GHSA-v), w 2.0.0 (GHSA-w), x 2.0.0 (GHSA-x) and 2 more, so it is left out. Your call.');
});

test('a brought-in package that is malware keeps the plain text', T, async () => {
  assert.equal(await reason({ vulns: [A, added('extra', 'MAL-1')] }), 'brings in extra 2.0.0, which has the advisory MAL-1');
});

test('malware anywhere among the brought-in packages means no choice is offered', T, async () => {
  assert.equal(await reason({ brought: ['v', 'w'], vulns: [A, added('v'), added('w', 'MAL-1')] }),
    'brings in v 2.0.0, which has the advisory GHSA-v');
});

test('a higher version that brings in nothing bad is still found and used', T, async () => {
  const out = await plan({ vulns: [A, added('extra')], later: { '1.1.0': {} } });
  assert.deepEqual(out.plan.upgrades.map((u) => [u.name, u.to]), [['lib', '1.1.0']]);
});
