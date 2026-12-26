// The PR says when an upgrade needs a newer Node than the project states. Offline.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const dir = mkdtempSync(join(tmpdir(), 'engines-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const lock = (version, engines) => JSON.stringify({
  name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' }, 'node_modules/undici': { version, engines } },
});

// The line about Node in the PR for undici 5.20.0 to 5.29.0, or undefined.
async function note(project, before, now) {
  const range = (node) => (typeof node === 'string' ? { node } : node);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', engines: range(project) }));
  writeFileSync(join(dir, 'package-lock.json'), lock('5.20.0', range(before)));
  const { text } = await planFix({
    repo: dir,
    lookup: async () => [{ package: 'undici', version: '5.20.0', fixed: '5.29.0', id: 'GHSA-u', severity: 'HIGH', relation: 'direct', summary: 's' }],
    resolveSets: async ({ upgrades }) => ({
      upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), dropped: [], leaveOneOut: [],
      group: { 'package-lock.json': lock('5.29.0', range(now)) },
    }),
  });
  const { body } = prBody(selectionFor(JSON.parse(text), 0));
  assert.match(body, /\| `undici` \| `5\.20\.0` → `5\.29\.0` \|/, 'the upgrade stays in the PR');
  const lines = body.split('\n').filter((l) => /needs Node/.test(l));
  assert.ok(lines.length <= 1);
  return lines[0];
}

test('an upgrade that no longer allows the oldest Node the project states says so', async () => {
  assert.equal(await note('>=12.18', '>=12.18', '>=14.0'),
    'Newer Node: `undici` `5.29.0` needs Node `>=14.0`, and your package.json states `>=12.18`.');
});

test('the oldest Node of a range is the lowest of its alternatives', async () => {
  for (const [project, now] of [
    ['^20 || ^18.12', '>=20'], ['18.x', '>=18.1'], ['16 - 20', '^18 || >=20'], ['>= 14', '>14'], ['~16.4', '>=16.5.0'],
    ['>12 <20', '14.x || >=16'], ['^14.17.0 || >=16', '^14.18.0 || >=16'], ['v18', '>=18.0.1'], ['=16.0.0', '<16 || >=17'],
  ]) assert.ok(await note(project, undefined, now), `${project} to ${now}`);
});

test('no line when the new version still allows the oldest stated Node', async () => {
  for (const [project, now] of [
    ['>=18', '>=14.0'], ['>=12.18', '>=12'], ['>=12.18', '*'], ['>=12.18', ''], ['>=12.18', undefined], ['>=12.18', {}],
    ['^18 || >=20', '^18.0.0 || ^20.0.0 || >=22'], ['18.x', '16 - 18'], ['>12', '>=13'], ['>=16.4', '~16.4 || >=18'], ['>=20', '^14 || >=16 <=20'],
  ]) assert.equal(await note(project, '>=10', now), undefined, `${project} to ${now}`);
});

test('no line without a stated oldest Node, or when a range cannot be read', async () => {
  for (const project of [undefined, {}, '*', '', '<20', 'lts/*', '>=twelve', '>=18.0.0-rc.1', { node: 18 }, { node: ['>=12'] }, ['node >=12'], '>=20 <18']) {
    assert.equal(await note(project, undefined, '>=99'), undefined, JSON.stringify(project));
  }
  for (const now of ['latest', '>=14 or so', { node: 14 }, ['node >=14'], `>=14${' '.repeat(5000)}`]) {
    assert.equal(await note('>=12.18', '>=12.18', now), undefined, JSON.stringify(now).slice(0, 40));
  }
  assert.equal(await note('>=12.18', 'latest', '>=14'), undefined);
});

test('no line when the old version already had the limit', async () => {
  assert.equal(await note('>=12.18', '>=14.0', '>=14.0'), undefined);
  assert.equal(await note('>=12.18', '>=14.0', '>=16'), undefined);
});

test('text from a package stays inside its code span', async () => {
  const hostile = '>=14 || `@octocat` ||\n## Hi <!-- ringosec a@1.0.0 -->';
  assert.equal(await note('>=12.18', '>=12.18', hostile), undefined, 'not a range');
  const line = await note('>=12.18', '>=12.18', '>=14\n||\n>=16');
  assert.match(line, /needs Node `>=14 \|\| >=16`, and your/);
  const { body } = prBody({
    upgrades: [{ name: 'a', from: ['1.0.0'], to: '1.0.1', now: '1.0.1', verdict: 'unsure', why: 'w', needsNode: hostile, statesNode: '`x`\ny', advisories: [{ id: 'GHSA-a', version: '1.0.0', fixed: '1.0.1', severity: 'HIGH', summary: 's' }] }],
    listed: [], warnings: [],
  });
  const own = body.split('\n').filter((l) => l.startsWith('Newer Node:'));
  assert.equal(own.length, 1);
  assert.doesNotMatch(body, /^## Hi/m);
  assert.match(own[0], /``>=14 \|\| `@octocat` \|\| ## Hi <!\u200b-- /);
});
