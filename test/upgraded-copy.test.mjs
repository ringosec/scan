// Two copies of one package: the PR names the version the upgraded copy moved to, not another parent's copy. Offline.
// Real npm makes this lockfile when the project itself uses another major, so each parent keeps its own copy.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'upgraded-copy-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const lock = (copies) => JSON.stringify({ name: 'app', lockfileVersion: 3, packages: {
  '': { name: 'app' },
  ...Object.fromEntries(Object.entries(copies).map(([path, version]) =>
    [`node_modules/${path}`, { version, ...(version === '1.9.0' && { engines: { node: '>=22' } }) }])),
} });

async function bodyOf(before, installed) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', engines: { node: '20' } }));
  writeFileSync(join(repo, 'package-lock.json'), lock(before));
  const { plan } = await planFix({
    repo,
    lookup: async () => [{ package: 'x', version: '1.2.3', fixed: '1.2.4', id: 'GHSA-x', severity: 'HIGH', relation: 'transitive', summary: 's' }],
    resolveSets: async ({ upgrades }) => ({ upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), dropped: [], leaveOneOut: [], group: { 'package-lock.json': lock(installed) } }),
  });
  return prBody(selectionFor(plan, 0)).body;
}
const row = (body) => body.split('\n').find((l) => l.startsWith('| `x`'));
const others = { x: '2.0.0', 'pinned/node_modules/x': '1.2.5' };

test('the row and the Node note are about the copy that moved, not another parent\'s copy', async () => {
  const body = await bodyOf({ ...others, 'loose/node_modules/x': '1.2.3' }, { ...others, 'loose/node_modules/x': '1.9.0' });
  assert.match(row(body), /`1\.2\.3` → `1\.9\.0` /);
  assert.match(body, />=22/);
  assert.match(body, /<!-- ringosec x@1\.2\.4 -->/);
});

test('one copy only: its new version', async () => {
  assert.match(row(await bodyOf({ x: '1.2.3' }, { x: '1.2.4' })), /`1\.2\.3` → `1\.2\.4` /);
});

test('the copy moved to a version that was already installed: that version', async () => {
  const body = await bodyOf({ ...others, 'loose/node_modules/x': '1.2.3' }, { ...others, 'loose/node_modules/x': '1.2.5' });
  assert.match(row(body), /`1\.2\.3` → `1\.2\.5` /);
  assert.doesNotMatch(body, />=22/);
});
