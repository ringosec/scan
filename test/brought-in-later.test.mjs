// The lowest fixed version can pin a package with an advisory. A later version of the same major is then used.
// The real npm CLI against the fake registry and OSV of stub.mjs. No internet.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveUpgrades } from '../src/fix/resolve.mjs';
import { startStub } from './stub.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'brought-in-later-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const vuln = (id, name, versions) => ({ id, name, versions, summary: 'bad', database_specific: { severity: 'HIGH' }, affected: [{
  package: { ecosystem: 'npm', name }, versions, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '9.0.0' }] }],
}] });
const EXTRA = vuln('GHSA-extra', 'extra', ['2.0.0']);
const bad = { dependencies: { extra: '2.0.0' } }, clean = { dependencies: { extra: '2.0.1' } };

// `one` 1.0.0 is installed and 1.0.1 is its lowest fixed version. `later` holds the versions after that.
async function run({ first = bad, later = {}, vulns = [EXTRA], skip = [] }) {
  const dist = (name, v) => ({ dist: { tarball: `http://127.0.0.1:9/${name}-${v}.tgz`, integrity: `sha512-${Buffer.alloc(64, name + v).toString('base64')}` } });
  const entry = (name, all) => ({ versions: Object.fromEntries(Object.entries(all).map(([v, m]) => [v, { name, version: v, ...dist(name, v), ...m }])) });
  const stub = await startStub({ vulns, packages: {
    one: entry('one', { '1.0.0': {}, '1.0.1': first, ...later }), extra: entry('extra', { '2.0.0': {}, '2.0.1': {} }),
  } });
  try {
    const repo = mkdtempSync(join(tmp, 'repo-')), cache = () => mkdtempSync(join(tmp, 'cache-'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { one: '1.0.0' } }));
    await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
      `--registry=${stub.url}`, `--cache=${cache()}`], { cwd: repo });
    return await resolveUpgrades({ repo, upgrades: [{ name: 'one', target: '1.0.1', direct: true }],
      registry: stub.url, osv: stub.url, cache: cache(), skip: new Set(skip) });
  } finally { await stub.close(); }
}
const landed = (out) => out.upgraded.map((u) => `${u.name}@${u.target}`);
const REASON = /^brings in extra 2\.0\.0, which has the advisory GHSA-extra$/;
const T = { timeout: 180_000 };

test('a later version that brings in nothing bad is used, the newest first', T, async () => {
  const out = await run({ later: { '1.1.0': clean, '1.2.0': clean, '1.3.0': bad, '2.0.0': clean } });
  assert.deepEqual(landed(out), ['one@1.2.0']);
  assert.deepEqual(out.dropped, []);
  assert.equal(JSON.parse(out.group['package.json']).dependencies.one, '1.2.0');
  const { packages } = JSON.parse(out.group['package-lock.json']);
  assert.deepEqual([packages['node_modules/one'].version, packages['node_modules/extra'].version], ['1.2.0', '2.0.1']);
});

test('when the later ones bring in the same, it is left out with the first reason, after three tries', T, async () => {
  const out = await run({ later: { '1.1.0': clean, '1.2.0': bad, '1.3.0': bad, '1.4.0': bad } });
  assert.deepEqual(landed(out), []);
  assert.deepEqual(out.dropped.map((d) => [d.name, d.target]), [['one', '1.0.1']]);
  assert.match(out.dropped[0].reason, REASON);
  assert.deepEqual(out.group, {});
});

test('a version that is too new, or has an advisory of its own, is not used', T, async () => {
  const out = await run({ later: { '1.1.0': clean, '1.2.0': clean, '1.3.0': { ...clean, age: 2 } }, vulns: [EXTRA, vuln('GHSA-own', 'one', ['1.2.0'])] });
  assert.deepEqual(landed(out), ['one@1.1.0']);
});

test('a closed PR for the version it lands on holds it back', T, async () => {
  const out = await run({ later: { '1.1.0': clean, '1.2.0': clean }, skip: ['one@1.2.0'] });
  assert.deepEqual(landed(out), []);
  assert.deepEqual(out.dropped, [{ name: 'one', target: '1.2.0', reason: 'closed' }]);
  assert.deepEqual(out.group, {});
});

test('a clean lowest version is still the one used', T, async () => {
  const out = await run({ first: clean, later: { '1.1.0': clean } });
  assert.deepEqual(landed(out), ['one@1.0.1']);
});
