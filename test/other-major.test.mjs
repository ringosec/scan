// A package installed in two majors: when the chosen major cannot be upgraded, the other one is tried.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix, selectionFor } from '../src/fix/plan.mjs';
import { prBody } from '../src/fix/body.mjs';

const repo = mkdtempSync(join(tmpdir(), 'other-major-'));
after(() => rmSync(repo, { recursive: true, force: true }));
const lock = { name: 'app', version: '1.0.0', lockfileVersion: 3, packages: {
  '': { name: 'app', version: '1.0.0' },
  'node_modules/ws': { version: '7.4.6' },
  'node_modules/jsdom/node_modules/ws': { version: '8.17.0' },
  'node_modules/zed': { version: '1.0.0' },
} };
writeFileSync(join(repo, 'package.json'), '{"name":"app"}\n');
writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(lock));

const adv = (name, version, fixed, severity) => ({ package: name, version, id: `GHSA-${name}-${version}`, severity, fixed, relation: 'transitive', summary: `bad ${name}` });
const lookup = async () => [adv('ws', '7.4.6', '7.5.10', 'CRITICAL'), adv('ws', '8.17.0', '8.17.1', 'HIGH'), adv('zed', '1.0.0', '1.0.1', 'LOW')];
const RANGE = "a parent's version range blocks the fixed version";
const files = { 'package-lock.json': JSON.stringify(lock) };
const plan = async (bad, extra = {}) => {
  const asked = [];
  const out = await planFix({ repo, lookup, resolveSets: async ({ upgrades }) => {
    asked.push(upgrades.map((u) => `${u.name}@${u.target}`));
    const ok = (u) => !bad.includes(`${u.name}@${u.target}`);
    return { upgraded: upgrades.filter(ok).map((u) => ({ ...u, remaining: [], open: [] })), group: files,
      leaveOneOut: [{ without: 'ws', includes: ['zed'], files }],
      dropped: upgrades.filter((u) => !ok(u)).map(({ name, target }) => ({ name, target, reason: RANGE })) };
  }, ...extra });
  return { ...out, asked };
};
const brief = (list) => list.map((p) => [`${p.name}@${p.from}`, p.reason]);
const TARGETS = /this pull request targets that one/;
const body = (selection) => prBody(selection).body;

test('the first major is dropped and nothing waits for a place: the other major goes in', async () => {
  const { plan: p, asked } = await plan(['ws@7.5.10']);
  assert.deepEqual(asked, [['ws@7.5.10', 'zed@1.0.1'], ['ws@8.17.1', 'zed@1.0.1']]);
  assert.deepEqual(p.upgrades.map((u) => `${u.name}@${u.to}`), ['ws@8.17.1', 'zed@1.0.1']);
  assert.deepEqual(brief(p.listed), [['ws@7.4.6', RANGE]]);
});

test('both majors dropped: each has its own reason, and no line says the other one is upgraded', async () => {
  const { plan: p, asked } = await plan(['ws@7.5.10', 'ws@8.17.1']);
  assert.equal(asked.length, 2);
  assert.deepEqual(brief(p.listed).sort(), [['ws@7.4.6', RANGE], ['ws@8.17.0', RANGE]]);
  assert.doesNotMatch(body(selectionFor(p, 0)), TARGETS);
});

test('the line stays only while the tested pull request upgrades the other major', async () => {
  const { plan: p, asked } = await plan([]);
  assert.equal(asked.length, 1);
  assert.match(body(selectionFor(p, 0)), TARGETS);
  const without = selectionFor(p, 1);
  assert.deepEqual(without.upgrades.map((u) => u.name), ['zed']);
  assert.doesNotMatch(body(without), TARGETS);
  assert.match(body(without), /another major version of this package was tried instead, and it is not in this pull request/);
});
