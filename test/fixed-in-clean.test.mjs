// The version after "fixed in" is asked about too: it can have advisories that the installed version does not have.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startStub } from './stub.mjs';

const CLI = resolve('src/cli.mjs');
// Affects `versions`, from the first of them up to `fixed`; without `fixed` there is no fixed version.
const vuln = (id, versions, fixed, more) => ({
  id, name: 'dep', versions, summary: 'bad', database_specific: { severity: 'HIGH' },
  affected: [{ package: { ecosystem: 'npm', name: 'dep' }, ranges: [{ type: 'SEMVER', events: [{ introduced: versions[0] }, ...(fixed ? [{ fixed }] : [])] }] }], ...more,
});

async function scan(t, vulns, ...args) {
  const stub = await startStub({ vulns });
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-clean-'));
  t.after(() => { stub.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { dep: '1' } }, 'node_modules/dep': { version: '1.0.0' } } }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  const { code, stdout } = await new Promise((done) => execFile(process.execPath, [CLI, 'scan', dir, ...args],
    { env: { ...process.env, RINGOSEC_OSV_URL: stub.url }, timeout: 60_000 }, (e, out) => done({ code: e?.code ?? 0, stdout: out })));
  return { code, stdout, line: stdout.split('\n').find((l) => l.includes('dep@1.0.0')), batches: stub.asked.filter((a) => a.url === '/v1/querybatch').length };
}

test('a suggested version with an advisory of its own is moved up to one without', async (t) => {
  const { code, line } = await scan(t, [vuln('A', ['1.0.0'], '1.1.0'), vuln('B', ['1.1.0'], '1.2.0')]);
  assert.equal(code, 1);
  assert.equal(line, '  HIGH      dep@1.0.0  A  fixed in 1.2.0  direct  bad');
});

test('without a clean version, the line says how many other advisories the suggested one has', async (t) => {
  const { line } = await scan(t, [vuln('A', ['1.0.0'], '1.1.0'), vuln('B', ['1.1.0'])]);
  assert.equal(line, '  HIGH      dep@1.0.0  A  fixed in 1.1.0, which has 1 other advisory  direct  bad');
});

test('it stops after three rounds, and does not call the last version clean', async (t) => {
  const { line, batches } = await scan(t, ['0', '1', '2', '3', '4'].map((n) => vuln(`V${n}`, [`1.${n}.0`], `1.${Number(n) + 1}.0`)));
  assert.equal(line, '  HIGH      dep@1.0.0  V0  fixed in 1.3.0, which has 1 other advisory  direct  bad');
  assert.equal(batches, 4);
});

test('when the extra lookup fails, the result stays and the version is not called clean', async (t) => {
  const { code, line } = await scan(t, [vuln('A', ['1.0.0'], '1.1.0'), vuln('B', ['1.1.0'], '1.2.0', { fail: 500 })]);
  assert.equal(code, 1);
  assert.equal(line, '  HIGH      dep@1.0.0  A  fixed in 1.1.0, not checked for other advisories  direct  bad');
});

test('a clean version is printed as before, also next to an advisory that has no fix', async (t) => {
  assert.equal((await scan(t, [vuln('A', ['1.0.0'], '1.1.0')])).line, '  HIGH      dep@1.0.0  A  fixed in 1.1.0  direct  bad');
  assert.equal((await scan(t, [vuln('A', ['1.0.0'], '1.1.0'), vuln('N', ['1.0.0', '1.1.0'])])).line,
    '  HIGH      dep@1.0.0  2 advisories  fixed in 1.1.0 (1 of 2; no fixed version for the rest)  direct');
});

test('--json asks once: it does not print the suggested version', async (t) => {
  const { stdout, batches } = await scan(t, [vuln('A', ['1.0.0'], '1.1.0'), vuln('B', ['1.1.0'], '1.2.0')], '--json');
  assert.equal(batches, 1);
  assert.deepEqual(Object.keys(JSON.parse(stdout).dependencies), ['ran', 'checked', 'skipped', 'advisories']);
});
