// An upgrade left out because it would add an advisory: the line says how many it fixes and which ones it adds.
// The real npm CLI against the fake registry and OSV of stub.mjs. No internet.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix } from '../src/fix/plan.mjs';
import { startStub } from './stub.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'trade-off-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const ALL = ['4.0.0', '4.0.1', '4.0.2', '4.0.3'];
// `fixed` null: no version fixes it.
const vuln = (id, versions, fixed, introduced = '0') => ({ id, name: 'lib', versions, summary: 'bad', database_specific: { severity: 'HIGH' }, affected: [{
  package: { ecosystem: 'npm', name: 'lib' }, ranges: [{ type: 'SEMVER', events: [{ introduced }, ...(fixed ? [{ fixed }] : [])] }],
}] });
const A = vuln('GHSA-a', ['4.0.0'], '4.0.1');
const B = vuln('GHSA-b', ['4.0.0', '4.0.1', '4.0.2'], '4.0.3');
const added = (id) => vuln(id, ['4.0.1', '4.0.2', '4.0.3'], null, '4.0.1');

async function reason(vulns, ages = {}) {
  const stub = await startStub({ vulns, packages: { lib: { versions: Object.fromEntries(ALL.map((v) => [v, {
    name: 'lib', version: v, ...(ages[v] !== undefined && { age: ages[v] }),
    dist: { tarball: `http://127.0.0.1:9/lib-${v}.tgz`, integrity: `sha512-${Buffer.alloc(64, v).toString('base64')}` },
  }])) } } });
  try {
    const repo = mkdtempSync(join(tmp, 'repo-')), cache = () => mkdtempSync(join(tmp, 'cache-'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lib: '4.0.0' } }));
    await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
      `--registry=${stub.url}`, `--cache=${cache()}`], { cwd: repo });
    const out = await planFix({ repo, registry: stub.url, osv: stub.url, cache: cache() });
    assert.equal(out.plan, undefined);
    return out.listed.find((p) => p.name === 'lib').reason;
  } finally { await stub.close(); }
}
const T = { timeout: 180_000 };

test('it says how many advisories the newest version fixes and which ones it adds', T, async () => {
  assert.equal(await reason([A, B, added('GHSA-x'), added('GHSA-y')]),
    '4.0.3 would fix 2 advisories but add 2 (GHSA-x, GHSA-y), so it is left out. Your call.');
});

test('more than three added advisories are counted', T, async () => {
  assert.equal(await reason([A, added('GHSA-v'), added('GHSA-w'), added('GHSA-x'), added('GHSA-y'), added('GHSA-z')]),
    '4.0.3 would fix 1 advisory but add 5 (GHSA-v, GHSA-w, GHSA-x and 2 more), so it is left out. Your call.');
});

test('a newest version that is too new is not the one compared', T, async () => {
  assert.equal(await reason([A, B, added('GHSA-x')], { '4.0.3': 2 }),
    '4.0.2 would fix 1 advisory but add 1 (GHSA-x), so it is left out. Your call.');
});

test('when no version old enough fixes anything, the text stays as it was', T, async () => {
  assert.equal(await reason([B, added('GHSA-x')], { '4.0.3': 2 }), 'the target has its own advisory, GHSA-x');
});

test('a version that still has malware is never offered as a choice', T, async () => {
  assert.equal(await reason([A, vuln('MAL-1', ['4.0.0', '4.0.1', '4.0.2'], '4.0.3'), added('GHSA-x')], { '4.0.3': 2 }),
    'the target has its own advisory, GHSA-x');
});

test('the pull request and the job summary print the line', () => {
  const line = '14.2.35 would fix 13 advisories but add 4 (GHSA-89xv-2m56-2m9x, GHSA-wfc6-r584-vfw7, GHSA-3h52-269p-cp9r and 1 more), so it is left out. Your call.';
  const listed = [{ name: 'next', from: ['14.1.0'], to: '14.2.35', reason: line, advisories: [] }];
  assert.ok(prBody({ upgrades: [], listed, warnings: [] }).body.includes(line));
});
