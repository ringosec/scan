// A pull request that only moves development tools must not make semantic-release publish a version.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prBody } from '../src/fix/body.mjs';
import { isOurs } from '../src/fix/open.mjs';
import { selectionFor } from '../src/fix/plan.mjs';

const DEV = 'chore(deps-dev): ringosec weekly upgrade', PROD = 'fix(deps): ringosec weekly upgrade';
const advisories = [{ id: 'GHSA-aaaa-bbbb-cccc', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'unsure', why: 'w' }];
const up = (name, over) => ({ name, from: ['1.0.0'], to: '1.0.1', before: ['1.0.0'], verdict: 'unsure', why: 'w', severity: 'HIGH', advisories, remaining: [], ...over });
const lock = (packages) => ({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...packages } }) });
const at = (over) => ({ version: '1.0.1', ...over });
const plan = (upgrades, group, leaveOneOut = []) => ({ upgrades, listed: [], warnings: [], leaveOneOut, group });
const title = (p, index = 0) => prBody(selectionFor(p, index)).title;

test('every upgraded package is a development tool', () => {
  const p = plan([up('a'), up('b')], lock({ 'node_modules/a': at({ dev: true }), 'node_modules/b': at({ dev: true }) }));
  assert.equal(title(p), 'chore(deps-dev): upgrade 2 packages with known advisories');
});

test('anything that can reach production keeps fix(deps)', () => {
  const fix = 'fix(deps): upgrade 1 package with known advisories';
  const one = (packages, over) => title(plan([up('a', over)], lock(packages)));
  assert.equal(one({ 'node_modules/a': at() }), fix, 'production');
  assert.equal(one({ 'node_modules/a': at({ devOptional: true }) }), fix, 'devOptional');
  assert.equal(one({ 'node_modules/a': at({ dev: true }), 'node_modules/x/node_modules/a': at() }), fix, 'a production copy too');
  assert.equal(one({}), fix, 'not in the lockfile');
  assert.equal(title(plan([up('a')], { 'yarn.lock': '' })), fix, 'not npm\'s lockfile');
  assert.equal(one({ 'node_modules/a': at({ dev: true }), 'node_modules/p': at() },
    { along: [{ name: 'p', from: '1.0.0', to: '1.0.1' }] }), fix, 'a production package moved along');
  assert.equal(title(plan([up('a'), up('b')], lock({ 'node_modules/a': at({ dev: true }), 'node_modules/b': at() }))),
    'fix(deps): upgrade 2 packages with known advisories', 'one of two');
});

test('leaving the production package out makes the rest development only', () => {
  const p = plan([up('a'), up('b')], lock({ 'node_modules/a': at({ dev: true }), 'node_modules/b': at() }), [
    { without: 'b', includes: ['a'], files: lock({ 'node_modules/a': at({ dev: true }), 'node_modules/b': { version: '1.0.0' } }) },
  ]);
  assert.match(title(p, 0), /^fix\(deps\): /);
  assert.equal(title(p, 1), 'chore(deps-dev): upgrade 1 package with known advisories');
});

const commit = (message, verified = true) => ({
  author: { login: 'github-actions[bot]', id: 41898282 }, committer: { login: 'web-flow' },
  commit: { message, verification: { verified } }, parents: [{ sha: 'b'.repeat(40) }],
});

test('both headlines are ours, and only with GitHub\'s signature', () => {
  assert.equal(isOurs(commit(PROD)), true);
  assert.equal(isOurs(commit(DEV)), true);
  assert.equal(isOurs(commit(DEV, false)), false);
  assert.equal(isOurs(commit('chore(deps-dev): something else')), false);
});
