// A left-out package that the upgrades fixed on the way is named as fixed, not as left out. Offline.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';
import { compare } from '../src/fix/select.mjs';

const dir = mkdtempSync(join(tmpdir(), 'also-fixed-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const lock = (packages) => JSON.stringify({ name: 'app', lockfileVersion: 3, packages: {
  '': { name: 'app' }, ...Object.fromEntries(packages.map(([path, version]) => [`node_modules/${path}`, { version }])),
} });
const BEFORE = [['up', '1.0.0'], ['up2', '1.0.0'], ['moved', '1.0.0'], ['gone', '1.0.0'], ['open', '1.0.0'], ['still', '1.0.0'],
  ['two', '1.0.0'], ['x/node_modules/two', '2.0.0']];
const AFTER = [['up', '1.0.1'], ['up2', '1.0.1'], ['moved', '1.0.5'], ['open', '1.0.5'], ['still', '1.0.0'],
  ['two', '1.0.5'], ['x/node_modules/two', '2.0.0']];
const SMALLER = [['up', '1.0.1'], ...BEFORE.slice(1)];
writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
writeFileSync(join(dir, 'package-lock.json'), lock(BEFORE));

// name -> the version each of its advisories is fixed in; every lower version is covered.
const FIXED = { up: ['1.0.1'], up2: ['1.0.1'], moved: ['1.0.2'], gone: ['1.0.2'], open: ['1.0.2', '1.0.9'], still: ['1.0.2'], two: ['2.0.1'] };
const osv = async (packages) => packages.flatMap(({ name, version }) => (FIXED[name] ?? [])
  .map((fixed, i) => ({ package: name, version, fixed, id: `GHSA-${name}-${i}`, severity: name.startsWith('up') ? 'HIGH' : 'LOW', relation: 'transitive', summary: 's' }))
  .filter((a) => compare(version, a.fixed) < 0));

const planWith = ({ lookup = osv, group = { 'package-lock.json': lock(AFTER) } } = {}) => planFix({
  repo: dir, cap: 2, lookup,
  resolveSets: async ({ upgrades }) => ({
    upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), dropped: [], group,
    leaveOneOut: [{ without: 'up2', includes: ['up'], files: { 'package-lock.json': lock(SMALLER) } }],
  }),
}).then(({ plan }) => JSON.parse(JSON.stringify(plan)));
const plan = await planWith();
const body = (index, p = plan) => prBody(selectionFor(p, index)).body;
const section = (text, title) => text.split(/^## /m).find((s) => s.startsWith(`${title}\n`)) ?? '';
const ALSO = 'Also fixed by these upgrades';
const REST = 'Not in this PR';

test('a package that no longer has any of its advisories is listed as also fixed, once', () => {
  const also = section(body(0), ALSO);
  assert.match(also, /^- `moved` `1\.0\.0` → `1\.0\.5`: \[GHSA-moved-0\]/m);
  assert.match(also, /^- `gone` `1\.0\.0` → no longer installed: \[GHSA-gone-0\]/m);
  assert.equal(also.match(/^- /gm).length, 2);
  assert.doesNotMatch(section(body(0), REST), /`moved`|`gone`/);
});

test('a changed package that is still open stays left out, with its installed version', () => {
  assert.match(section(body(0), REST), /^- `open` .*now installed `1\.0\.5`\.$/m);
  assert.match(section(body(0), REST), /^- `still` /m);
});

test('one of two majors still open: neither is called fixed', () => {
  assert.match(section(body(0), REST), /^- `two` `1\.0\.0`.*now installed `1\.0\.5`, `2\.0\.0`\.$/m);
});

test('a smaller set is judged by its own lockfile', () => {
  assert.equal(section(body(1), ALSO), '');
  assert.match(section(body(1), REST), /^- `moved` /m);
});

test('the marker names only the planned upgrades', () => {
  assert.match(body(0), /<!-- ringosec up@1\.0\.1 up2@1\.0\.1 -->/);
});

test('without a lockfile of npm, or when OSV does not answer again, nothing is called fixed', async () => {
  assert.equal(section(body(0, await planWith({ group: { 'pnpm-lock.yaml': 'lockfileVersion: 9' } })), ALSO), '');
  let calls = 0;
  const once = await planWith({ lookup: async (packages) => { if (calls++) throw new Error('OSV is down'); return osv(packages); } });
  assert.match(section(body(0, once), REST), /^- `moved` .*now installed `1\.0\.5`\.$/m);
  assert.doesNotMatch(section(body(0, once), ALSO), /`moved`/);
});

test('the limit names its number and when the package comes, unless no pull request is open', () => {
  assert.match(section(body(0), REST), /^- `still` .*: over the limit of 2 packages for one pull request; a later run takes it after this one is merged\./m);
  const none = prBody({ upgrades: [], listed: plan.listed, warnings: [] }).body;
  assert.match(none, /over the limit of 2 packages for one pull request\./);
  assert.doesNotMatch(none, /after this one/);
});

test('the major pull request says it takes one upgrade, not that a limit was passed', () => {
  const listed = [{ name: 'other', from: ['1.0.0'], to: '2.0.0', severity: 'HIGH', reason: 'cap', cap: 1, advisories: [] }];
  const text = (upgrades) => prBody({ upgrades, listed, warnings: [] }, { major: true }).body;
  const { upgrades } = plan;
  assert.match(text(upgrades.slice(0, 1)), /^- `other` .*: one major upgrade per pull request; a later run takes it after this one is merged\./m);
  assert.match(text([]), /^- `other` .*: one major upgrade per pull request\./m);
  for (const body of [text(upgrades.slice(0, 1)), text([])]) assert.doesNotMatch(body, /over the limit/);
});

test('odd names and versions are escaped', () => {
  const text = prBody({ upgrades: [], warnings: [], listed: [{
    name: 'a`b\n## x <!-- y', from: ['1.0.0'], to: '1.0.1', advisories: [], reason: 'cap', now: ['2`\n- z'], fixed: true,
  }] }).body;
  assert.doesNotMatch(text, /^## x|^- z|<!-- y/m);
  assert.match(section(text, ALSO), /^- ``a`b/m);
});

const alsoLine = (from, now) => section(prBody({ upgrades: [], warnings: [], listed: [{
  name: 'ansi', from, to: '9.9.9', advisories: [], reason: 'cap', now, fixed: true,
}] }).body, ALSO);

test('another installed major is not shown as what the package became', () => {
  assert.match(alsoLine(['4.1.0'], ['3.0.1', '4.1.1']), /^- `ansi` `4\.1\.0` → `4\.1\.1`:/m);
  assert.match(alsoLine(['3.0.0', '4.1.0'], ['3.0.1', '4.1.1']), /^- `ansi` `3\.0\.0`, `4\.1\.0` → `3\.0\.1`, `4\.1\.1`:/m);
  assert.match(alsoLine(['0.2.1'], ['0.1.9', '0.2.4']), /^- `ansi` `0\.2\.1` → `0\.2\.4`:/m);
});

test('a newer major that replaced the old copy gets the arrow, an older one next to it does not', () => {
  assert.match(alsoLine(['4.1.0'], ['3.0.1', '5.0.0']), /^- `ansi` `4\.1\.0` → `5\.0\.0`:/m);
});

test('only an older major is left: the old copy is gone, and no arrow points at the other one', () => {
  assert.match(alsoLine(['4.1.0'], ['3.0.1']), /^- `ansi` `4\.1\.0` is no longer installed, only `3\.0\.1`:/m);
  assert.doesNotMatch(alsoLine(['4.1.0'], ['3.0.1']), /→/);
});
