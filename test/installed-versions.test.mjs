// The PR names the versions in the tested lockfile, not the ones the plan asked for. Offline.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const dir = mkdtempSync(join(tmpdir(), 'installed-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const lock = (packages) => JSON.stringify({ name: 'app', lockfileVersion: 3, packages: {
  '': { name: 'app' }, ...Object.fromEntries(packages.map(([path, version]) => [`node_modules/${path}`, { version }])),
} });
const BEFORE = [['leaf', '1.0.0'], ['x/node_modules/leaf', '2.0.0'], ['moved', '0.1.0'], ['gone', '0.1.0'], ['still', '0.1.0'], ['z', '1.0.0']];
writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
writeFileSync(join(dir, 'package-lock.json'), lock(BEFORE));
const adv = (name, version, fixed) => ({ package: name, version, fixed, id: `GHSA-${name}`, severity: 'HIGH', relation: 'transitive', summary: 's' });

const { plan } = await planFix({
  repo: dir,
  lookup: async () => [adv('leaf', '1.0.0', '1.0.1'), adv('leaf', '2.0.0', '2.0.1'), adv('moved', '0.1.0', '0.2.0'), adv('gone', '0.1.0', '0.2.0'), adv('still', '0.1.0', '0.2.0'), adv('z', '1.0.0', '1.0.1')],
  resolveSets: async ({ upgrades }) => ({
    upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), dropped: [],
    // npm went past the target of leaf, and moved two packages nobody asked for.
    group: { 'package-lock.json': lock([['leaf', '1.0.3'], ['x/node_modules/leaf', '2.0.4'], ['moved', '0.2.5'], ['still', '0.1.0'], ['z', '1.0.1']]) },
    leaveOneOut: [{ without: 'z', includes: ['leaf'], files: { 'package-lock.json': lock([['leaf', '1.0.2'], ['y/node_modules/leaf', '1.0.0'], ...BEFORE.slice(1)]) } }],
  }),
});
const body = (index) => prBody(selectionFor(plan, index)).body;
const line = (text, start) => text.split('\n').find((l) => l.startsWith(start));

test('the table shows the installed version, and the marker keeps the target so a closed PR stays closed', () => {
  assert.match(line(body(0), '| `leaf`'), /`1\.0\.0` → `1\.0\.3` /);
  assert.match(body(0), /<!-- ringosec leaf@1\.0\.1 z@1\.0\.1 -->/);
});

test('a listed package that was fixed on the way says so, one that did not says nothing', () => {
  assert.match(line(body(0), '- `moved`'), /^- `moved` `0\.1\.0` → `0\.2\.5`: /);
  // 1.0.3 is the other copy: it came from 1.0.0, which the table shows.
  assert.match(line(body(0), '- `leaf` `2.0.0`'), /`2\.0\.0` → `2\.0\.4`: /);
  assert.match(line(body(0), '- `gone`'), /→ no longer installed: /);
  assert.doesNotMatch(line(body(0), '- `still`'), /→ `0\.1\.0`|The upgrades above/);
});

test('a smaller set is read from its own lockfile, older copies too', () => {
  assert.match(line(body(1), '| `leaf`'), /`1\.0\.0` → `1\.0\.2` /);
  assert.match(body(1), /Older copies still installed after this upgrade: `1\.0\.0`/);
  assert.doesNotMatch(line(body(1), '- `leaf` `2.0.0`'), /The upgrades above/);
  assert.doesNotMatch(line(body(1), '- `moved`'), /The upgrades above/);
  assert.doesNotMatch(line(body(1), '- `z`'), /The upgrades above/);
});
