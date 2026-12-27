// Days to merge and fixed advisories in the monthly report, read from the PR text that prBody really writes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prBody } from '../src/fix/body.mjs';
import { run } from '../scripts/monthly-report.mjs';

const BOT = { login: 'github-actions[bot]', id: 41898282 };
const HUMAN = { login: 'someone', id: 7 };
const [A, B, C, OPEN, SKIPPED, LOGGED] = ['2222', '3333', '4444', '5555', '6666', '7777'].map((x) => `GHSA-${x}-cfgh-jmpq`);
const commit = (author) => ({
  author, committer: { login: 'web-flow' }, parents: [{}],
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } },
});
const pr = (number, mergedAt, body, over = {}) => ({
  number, created_at: '2026-02-01T00:00:00Z', state: 'closed', merged_at: mergedAt, user: BOT, body, title: 't',
  head: { ref: 'ringosec/fix', repo: { full_name: 'o/a' } }, commits: [commit(BOT)], ...over,
});
const advisory = (id) => ({ id, severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'reachable', why: 'w' });
const body = (ids, { open = [], listed = [], log = '' } = {}) => prBody({
  upgrades: [{ name: 'x', from: ['1.0.0'], to: '1.0.1', severity: 'HIGH', verdict: 'reachable', why: 'w', advisories: ids.map(advisory), open: open.map(advisory) }],
  listed, warnings: [],
}, { log }).body;

async function report(prs) {
  const out = [], err = [];
  const fetch = async (url) => {
    const id = /\/pulls\/(\d+)\/commits$/.exec(new URL(url).pathname)?.[1];
    return new Response(JSON.stringify(id ? prs.find((p) => p.number === Number(id)).commits : prs));
  };
  const code = await run(['--repo', 'o/a', '--month', '2026-02'], { fetch, now: new Date('2026-03-20T00:00:00Z'), env: {}, log: (l) => out.push(l), error: (l) => err.push(l) });
  assert.equal(code, 0, err.join('\n'));
  return out.join('\n');
}
// The row of one pull request in the table of merged ones.
const row = (out, n) => out.split('### Merged pull requests')[1]?.split('\n').find((l) => l.includes(`/pull/${n})`));
const link = (id) => `[\`${id}\`](https://github.com/advisories/${id})`;

test('each merged pull request has its days and fixed advisories, and the month has a median', async () => {
  const out = await report([
    pr(1, '2026-02-02T00:00:00Z', body([A, B])),
    pr(2, '2026-02-06T00:00:00Z', body([C])),
    pr(3, null, body([LOGGED])),
  ]);
  assert.equal(row(out, 1), `| [#1](https://github.com/o/a/pull/1) | 1 day | ${link(A)} ${link(B)} |`);
  assert.equal(row(out, 2), `| [#2](https://github.com/o/a/pull/2) | 5 days | ${link(C)} |`);
  assert.equal(row(out, 3), undefined);
  assert.match(out, /^Median time from opened to merged: 3 days$/m);
  assert.doesNotMatch(out, new RegExp(LOGGED));
});

test('advisories that the pull request did not fix are left out', async () => {
  const listed = [{ name: 'y', from: ['1.0.0'], to: '2.0.0', reason: 'major', verdict: 'reachable', advisories: [advisory(SKIPPED)] }];
  const log = `- [${LOGGED}](https://osv.dev/vulnerability/${LOGGED}), HIGH`;
  const text = body([A], { open: [OPEN], listed, log });
  for (const id of [OPEN, SKIPPED, LOGGED]) assert.ok(text.includes(id), id);
  const out = await report([pr(1, '2026-02-02T00:00:00Z', text)]);
  assert.ok(row(out, 1).endsWith(`| ${link(A)} |`), row(out, 1));
});

test('advisories that the pull request only counts are counted here too', async () => {
  const ids = [...'23456789cfgh'].map((x) => `GHSA-${x.repeat(4)}-cfgh-jmpq`);
  // GitHub's web editor saves \r\n.
  const out = await report([pr(1, '2026-02-02T00:00:00Z', body(ids).replaceAll('\n', '\r\n'))]);
  assert.equal(row(out, 1).match(/github\.com\/advisories/g).length, 10);
  assert.match(row(out, 1), / \+2 more \|$/);
});

test('a pull request merged after edits says so', async () => {
  const out = await report([pr(1, '2026-02-01T06:00:00Z', body([A]), { commits: [commit(BOT), commit(HUMAN)] })]);
  assert.equal(row(out, 1), `| [#1](https://github.com/o/a/pull/1) (merged after edits) | under 1 day | ${link(A)} |`);
});

test('missing and hostile advisory IDs are not recorded', async () => {
  const hostile = ['GHSA-2222-cfgh-jmpq](https://evil.example)', 'GHSA-aaaa-cfgh-jmpq', 'GHSA-2222-cfgh-jmpq-x', '@everyone | <img>', 'CVE-2026-1'];
  const mismatch = `- [${A}](https://evil.example/${A}), HIGH`;
  const out = await report([pr(1, '2026-02-02T00:00:00Z', null), pr(2, '2026-02-02T00:00:00Z', body(hostile)), pr(3, '2026-02-02T00:00:00Z', mismatch)]);
  for (const n of [1, 2, 3]) assert.ok(row(out, n).endsWith('| 1 day | not recorded |'), row(out, n));
  assert.doesNotMatch(out, /evil|everyone|<img/);
});

test('a fixed malware report is listed with its own link', async () => {
  const mal = 'MAL-2025-47141';
  const malLink = `[\`${mal}\`](https://osv.dev/vulnerability/${mal})`;
  const lookalikes = ['MAL-25-1', 'MAL-2025-', 'MAL-2025-1x', 'XMAL-2025-1', 'MAL-2025-12345678901'];
  const mismatch = `- [${mal}](https://evil.example/${mal}), MALWARE`;
  const out = await report([body([mal]), body([A, mal, mal]), body(lookalikes), mismatch]
    .map((text, i) => pr(i + 1, '2026-02-02T00:00:00Z', text)));
  assert.ok(row(out, 1).endsWith(`| ${malLink} |`), row(out, 1));
  assert.ok(row(out, 2).endsWith(`| ${link(A)} ${malLink} |`), row(out, 2));
  for (const n of [3, 4]) assert.ok(row(out, n).endsWith('| not recorded |'), row(out, n));
});

test('the report says what it covers, also in a month with no pull request', async () => {
  for (const prs of [[], [pr(1, null, '')], [pr(1, '2026-02-02T00:00:00Z', '')]]) {
    const out = await report(prs);
    assert.match(out, /^This covers every weekly fix pull request in the repository, not every open advisory in it\.$/m);
    assert.equal(/Median/.test(out), Boolean(prs[0]?.merged_at));
  }
});

const also = (name, ids, over = {}) => ({ name, from: ['1.0.0'], to: '1.0.5', reason: 'cap', verdict: 'reachable', now: ['1.0.5'], fixed: true, advisories: ids.map(advisory), ...over });
const ALSO = /^Fixed on the way by those upgrades.*$/m;

test('advisories that the upgrades also fixed count too, with their packages', async () => {
  const five = [...'89cfg'].map((x) => `GHSA-${x.repeat(4)}-cfgh-jmpq`);
  // A is in both places, and the test output holds a copy of the section.
  const copy = `## Also fixed by these upgrades\n\n- \`fake\` \`1.0.0\` → \`1.0.5\`: [${LOGGED}](https://osv.dev/vulnerability/${LOGGED})`;
  const text = body([A], { listed: [also('moved', five), also('@s/gone', [A], { now: [] })], log: copy });
  assert.match(text, /\+2 more$/m);
  for (const saved of [text, text.replaceAll('\n', '\r\n')]) {
    const out = await report([pr(1, '2026-02-02T00:00:00Z', saved)]);
    assert.ok(row(out, 1).endsWith(`| ${[A, ...five.slice(0, 3)].map(link).join(' ')} +2 more |`), row(out, 1));
    assert.equal(out.match(ALSO)?.[0], 'Fixed on the way by those upgrades, not upgraded directly: `moved`, `@s/gone`');
    assert.doesNotMatch(out, new RegExp(`${LOGGED}|fake`));
  }
});

test('packages that the pull request only counts as also fixed are counted here too', async () => {
  const text = body([A], { listed: Array.from({ length: 60 }, (_, i) => also(`p${i}`, [B])) });
  const more = Number(/^- and (\d+) more packages$/m.exec(text)[1]);
  const line = (await report([pr(1, '2026-02-02T00:00:00Z', text)])).match(ALSO)[0];
  assert.equal(line.match(/`p\d+`/g).length + more, 60);
  assert.ok(line.endsWith(`, +${more} more`), line);
});

test('a hostile also fixed line adds no link, and a report without the section stays as it was', async () => {
  const text = `\n## Also fixed by these upgrades\n\n- \`[x](https://evil.example)\` \`1\` → \`2\`: [${A}](https://evil.example/${A})\n- \`@everyone <img>\` \`1\` → \`2\`: [${B}](https://osv.dev/vulnerability/${B})\n`;
  const out = await report([pr(1, '2026-02-02T00:00:00Z', text)]);
  assert.ok(row(out, 1).endsWith(`| ${link(B)} |`), row(out, 1));
  assert.doesNotMatch(out, /evil/);
  assert.match(out.match(ALSO)[0], /: `[^`]*everyone[^`]*`$/);
  assert.doesNotMatch(await report([pr(1, '2026-02-02T00:00:00Z', body([A]))]), ALSO);
});
