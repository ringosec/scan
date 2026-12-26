// A closed PR holds its upgrades back: the next PR says which one it was, and how to get them again.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix } from '../src/fix/plan.mjs';

const repo = mkdtempSync(join(tmpdir(), 'fix-closed-'));
after(() => rmSync(repo, { recursive: true, force: true }));
const names = ['bad', 'ok'];
writeFileSync(join(repo, 'package.json'), '{"name":"app"}');
writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
  '': { dependencies: { bad: '^1.0.0', ok: '^1.0.0' } },
  ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])),
} }));
const lookup = async () => names.map((name) => ({ package: name, version: '1.0.0', id: `GHSA-${name}`, severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 's' }));
const resolves = async ({ upgrades }) => ({ upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), group: { 'package-lock.json': '{}' }, leaveOneOut: [], dropped: [] });
const plan = async (closed, resolveSets = resolves) => {
  const out = await planFix({ repo, lookup, resolveSets, closed });
  return out.plan ?? { upgrades: [], listed: out.listed, warnings: out.warnings };
};
const RUN = { command: 'npm test', node: '24.1.0', repo: 'a/b', baseSha: 'a'.repeat(40), baseExit: 0, exit: 0, runUrl: 'https://github.com/a/b/actions/runs/7', log: 'ok\n' };
const line = (selection, name, run) => prBody(selection, { ...RUN, ...run }).body.split('\n').find((l) => l.startsWith(`- \`${name}\``));
const closedPr = (number, ...pairs) => ({ number, body: `text\n\n<!-- ringosec ${pairs.join(' ')} -->\n` });

test('names the closed PR and the way back, on GitHub and on GitLab', async () => {
  const held = await plan([closedPr(7, 'bad@1.0.1')]);
  assert.match(line(held, 'bad'), /closed without merging: #7\. To get it again, edit the description of #7 and delete `bad@1\.0\.1` from its last line\./);
  assert.match(line(held, 'bad', { projectUrl: 'https://gitlab.com/a/b' }), /earlier merge request .*: !7\. .* description of !7 /);
});

test('the named way back works, for that package only', async () => {
  const pr = closedPr(7, 'bad@1.0.1', 'ok@1.0.1');
  assert.deepEqual((await plan([pr])).upgrades, []);
  const [, pair] = line(await plan([pr]), 'bad').match(/delete `([^`]+)` from its last line/);
  const again = await plan([{ ...pr, body: pr.body.replace(pair, '') }]);
  assert.deepEqual(again.upgrades.map((u) => u.name), ['bad']);
  assert.deepEqual(again.listed.map((p) => [p.name, p.reason]), [['ok', 'closed']]);
  // The only one on the line.
  const alone = closedPr(8, 'bad@1.0.1');
  assert.deepEqual((await plan([{ ...alone, body: alone.body.replace(pair, '') }])).upgrades.map((u) => u.name), names);
});

test('several closed PRs: names the newest, in any order', async () => {
  for (const order of [[3, 9, 5], [9, 5, 3]]) assert.match(line(await plan(order.map((n) => closedPr(n, 'bad@1.0.1'))), 'bad'), /: #9\./);
});

test('a target moved onto a closed version names that version, which is the one on the closed PR', async () => {
  const moved = async (input) => ({ ...await resolves({ upgrades: input.upgrades.filter((u) => u.name !== 'bad') }), dropped: [{ name: 'bad', target: '1.0.3', reason: 'closed' }] });
  assert.match(line(await plan([closedPr(4, 'bad@1.0.3')], moved), 'bad'), /#4 and delete `bad@1\.0\.3`/);
});

test('a body without a number still renders', async () => {
  assert.match(line(await plan([closedPr(undefined, 'bad@1.0.1').body]), 'bad'), /closed without merging\./);
  assert.match(line(await plan([closedPr('7](http://x)', 'bad@1.0.1')]), 'bad'), /closed without merging\./);
});
