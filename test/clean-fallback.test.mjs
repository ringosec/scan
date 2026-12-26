// The version that fixes everything can have a new advisory of its own. A clean version that fixes some is then used.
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

const tmp = mkdtempSync(join(tmpdir(), 'clean-fallback-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const vuln = (id, versions, fixed, introduced = '0') => ({ id, name: 'lib', versions, summary: 'bad', database_specific: { severity: 'HIGH' }, affected: [{
  package: { ecosystem: 'npm', name: 'lib' }, ranges: [{ type: 'SEMVER', events: [{ introduced }, { fixed }] }],
}] });
// 4.0.0 is installed. 4.0.3 fixes A and B and adds NEW, which only 5.0.0 fixes. 4.0.1 and 4.0.2 fix A and add nothing.
const A = vuln('GHSA-a', ['4.0.0'], '4.0.1');
const B = vuln('GHSA-b', ['4.0.0', '4.0.1', '4.0.2'], '4.0.3');
const NEW = vuln('GHSA-new', ['4.0.3'], '5.0.0', '4.0.3');

async function plan({ vulns = [A, B, NEW], ages = {}, closed } = {}) {
  const stub = await startStub({ vulns, packages: { lib: { versions: Object.fromEntries(['4.0.0', '4.0.1', '4.0.2', '4.0.3', '5.0.0'].map((v) => [v, {
    name: 'lib', version: v, ...(ages[v] !== undefined && { age: ages[v] }),
    dist: { tarball: `http://127.0.0.1:9/lib-${v}.tgz`, integrity: `sha512-${Buffer.alloc(64, v).toString('base64')}` },
  }])) } } });
  try {
    const repo = mkdtempSync(join(tmp, 'repo-')), cache = () => mkdtempSync(join(tmp, 'cache-'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lib: '4.0.0' } }));
    await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
      `--registry=${stub.url}`, `--cache=${cache()}`], { cwd: repo });
    return await planFix({ repo, registry: stub.url, osv: stub.url, cache: cache(), ...(closed && { closed }) });
  } finally { await stub.close(); }
}
const ids = (list) => list.map((a) => a.id);
const T = { timeout: 180_000 };
const TRADE = '4.0.3 would fix 2 advisories but add 1 (GHSA-new), so it is left out. Your call.';
const leftOut = (out, reason = 'the target has its own advisory, GHSA-new') => {
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.listed.map((p) => [p.name, p.reason]), [['lib', reason]]);
};

test('the highest clean version is used, and what it leaves open is listed with the reason', T, async () => {
  const { plan: p } = await plan();
  const [u] = p.upgrades;
  assert.deepEqual([u.to, ids(u.advisories), ids(u.open)], ['4.0.2', ['GHSA-a'], ['GHSA-b']]);
  assert.match(prBody(p).body, /Still open after this upgrade: \[GHSA-b\]\S*, HIGH, fixed in `4\.0\.3`, which has the advisory \[GHSA-new\]/);
});

test('a clean version that is too new is not used', T, async () => {
  assert.equal((await plan({ ages: { '4.0.2': 2 } })).plan.upgrades[0].to, '4.0.1');
});

test('a clean version whose pull request was closed is not used', T, async () => {
  assert.equal((await plan({ closed: ['<!-- ringosec lib@4.0.2 -->'] })).plan.upgrades[0].to, '4.0.1');
});

test('with no clean version it stays left out, and says what the newest one would do', T, async () => {
  leftOut(await plan({ vulns: [A, B, vuln('GHSA-new', ['4.0.1', '4.0.2', '4.0.3'], '5.0.0', '4.0.1')] }), TRADE);
});

test('a version that still has malware is not used', T, async () => {
  leftOut(await plan({ vulns: [A, vuln('MAL-1', ['4.0.0', '4.0.1', '4.0.2'], '4.0.3'), NEW] }), TRADE);
});

test('a clean full fix is still preferred', T, async () => {
  const { plan: p } = await plan({ vulns: [A, B] });
  assert.deepEqual([p.upgrades[0].to, p.upgrades[0].open ?? []], ['4.0.3', []]);
});
