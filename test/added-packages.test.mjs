// The PR names the packages its lockfile adds, from the file set that was tested. Offline.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const dir = mkdtempSync(join(tmpdir(), 'added-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const lock = (packages) => JSON.stringify({ name: 'app', lockfileVersion: 3, packages: {
  '': { name: 'app' },
  // Not from the registry, but installed before and after: neither is new.
  'node_modules/ours': { resolved: 'packages/ours', link: true },
  'node_modules/forked': { version: '1.0.0', resolved: 'git+ssh://git@github.com/o/forked.git#abc' },
  ...Object.fromEntries(packages.map(([path, version]) => [`node_modules/${path}`, { version }])),
} });
writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
writeFileSync(join(dir, 'package-lock.json'), lock([['web', '1.0.0'], ['z', '1.0.0'], ['old', '1.0.0'], ['older', '1.0.0']]));

const UP = [['web', '1.0.1'], ['z', '1.0.1']];
const KEPT = [['old', '1.0.0'], ['older', '1.0.0']];
const many = (n) => Array.from({ length: n }, (_, i) => [`new-${String(i + 1).padStart(2, '0')}`, `2.0.${i}`]);
const adv = (name) => ({ package: name, version: '1.0.0', fixed: '1.0.1', id: `GHSA-${name}`, severity: 'HIGH', relation: 'direct', summary: 's' });

async function body(group, { index = 0, smaller, run } = {}) {
  const { plan } = await planFix({
    repo: dir,
    lookup: async () => [adv('web'), adv('z')],
    resolveSets: async ({ upgrades }) => ({
      upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), dropped: [], group: { 'package-lock.json': lock(group) },
      leaveOneOut: smaller ? [{ without: 'z', includes: ['web'], files: { 'package-lock.json': lock(smaller) } }] : [],
    }),
  });
  return prBody(selectionFor(JSON.parse(JSON.stringify(plan)), index), run).body;
}
const part = (text) => /## Packages this (?:PR|merge request) adds\n([^\n]*)\n\n/.exec(text)?.[1];

test('18 new packages are named with their versions, in order', async () => {
  const text = part(await body([...UP, ...KEPT, ...many(18).reverse()]));
  assert.equal(text, `18 new packages: ${many(18).map(([n, v]) => `\`${n}@${v}\``).join(', ')}.`);
});

test('no new package: nothing is printed, also when one is gone or another copy of one is installed', async () => {
  assert.doesNotMatch(await body([...UP, ...KEPT]), /this PR adds|\d new package|no longer installed/);
  assert.doesNotMatch(await body([...UP, ['web/node_modules/old', '3.0.0']]), /this PR adds|\d new package|no longer installed/);
});

test('more than 20: the first 20 and how many more', async () => {
  const text = part(await body([...UP, ...KEPT, ...many(23)]));
  assert.match(text, /^23 new packages: `new-01@2\.0\.0`, .*`new-20@2\.0\.19` and 3 more\.$/);
  assert.doesNotMatch(text, /new-21/);
});

test('one new package, and how many are no longer installed', async () => {
  assert.equal(part(await body([...UP, ['a', '1.0.0'], ['web/node_modules/a', '2.0.0']])),
    '1 new package: `a@1.0.0`, `a@2.0.0`. 2 packages are no longer installed.');
  assert.equal(part(await body([...UP, ['old', '1.0.0'], ['a', '1.0.0']], { run: { projectUrl: 'https://gitlab.example.com/g/r' } })),
    '1 new package: `a@1.0.0`. 1 package is no longer installed.');
});

test('a hostile name stays inside its code span', async () => {
  const text = part(await body([...UP, ...KEPT, ['x`\n@octocat <!-- ringosec y@1.0.0 -->', '1.0.0']]));
  assert.equal(text, '1 new package: ``x` @octocat <!\u200b-- ringosec y@1.0.0 -->@1.0.0``.');
});

test('hostile and long names do not push the body over its limit', async () => {
  const long = Array.from({ length: 2000 }, (_, i) => [`${'`'.repeat(5000)}${i}`, '1.0.0']);
  assert.ok((await body([...UP, ...KEPT, ...long])).length < 60_000);
});

test('a smaller set names what its own lockfile adds, not what the whole group adds', async () => {
  const smaller = [['web', '1.0.1'], ['z', '1.0.0'], ...KEPT, ['from-web', '1.0.0']];
  assert.equal(part(await body([...UP, ...KEPT, ['from-web', '1.0.0'], ['from-z', '1.0.0']], { index: 1, smaller })), '1 new package: `from-web@1.0.0`.');
});

test('a plan that does not say what was installed before claims nothing', () => {
  const plan = { upgrades: [], listed: [], warnings: [], leaveOneOut: [], group: { 'package-lock.json': lock([['a', '1.0.0']]) } };
  assert.equal(part(prBody(selectionFor(plan, 0)).body), undefined);
});
