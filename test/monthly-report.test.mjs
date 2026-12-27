import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { run as mergeRate } from '../scripts/merge-rate.mjs';
import { run } from '../scripts/monthly-report.mjs';

const NOW = new Date('2026-03-01T00:00:00Z');
const BOT = { login: 'github-actions[bot]', id: 41898282 };
const HUMAN = { login: 'someone', id: 7 };
const commit = (author) => ({
  author, committer: { login: 'web-flow' }, parents: [{}],
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } },
});
const pr = (number, created, over = {}) => ({
  number, created_at: created, state: 'closed', merged_at: null, user: BOT, body: '', title: 't',
  head: { ref: 'ringosec/fix', repo: { full_name: 'o/a' } }, commits: [commit(BOT)], ...over,
});
const merged = { merged_at: '2026-02-20T00:00:00Z' };
const PRS = [
  pr(1, '2026-01-31T23:59:59Z', merged),
  pr(2, '2026-02-01T00:00:00Z', { ...merged, body: 'x <!-- ringosec lodash@4.17.21 @a/b@1.2.3 -->' }),
  pr(3, '2026-02-08T00:00:00Z', { ...merged, commits: [commit(BOT), commit(HUMAN)], body: '<!-- ringosec ws@8.17.1 -->' }),
  pr(4, '2026-02-10T00:00:00Z', { body: '<!-- ringosec closed-one@1.0.0 -->' }),
  pr(5, '2026-02-15T00:00:00Z', { state: 'open', body: null }),
  pr(6, '2026-02-15T00:00:00Z', { ...merged, user: HUMAN }),
];
function fake(prs, fail) {
  return async (url) => {
    const path = new URL(url).pathname;
    const id = /\/pulls\/(\d+)\/commits$/.exec(path)?.[1];
    if (fail?.(path)) return new Response('{"message":"down"}', { status: 502 });
    return new Response(JSON.stringify(id ? prs.find((p) => p.number === Number(id)).commits : prs));
  };
}
async function report(args, fetch, now = NOW) {
  const out = [], err = [];
  const code = await run(args, { fetch, now, env: {}, log: (l) => out.push(l), error: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const FEB = ['--repo', 'o/a', '--month', '2026-02'];
const dir = mkdtempSync(join(tmpdir(), 'monthly-report-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('every count is the one merge-rate gives for the same pull requests', async () => {
  const { code, out, err } = await report(FEB, fake(PRS.slice(1)));
  assert.equal(code, 0, err);
  const file = join(dir, 'repos.json');
  writeFileSync(file, '["o/a"]');
  const lines = [];
  await mergeRate(['--repos', file, '--weeks', '4', '--min-n', '1', '--min-rate', '0.1'], { fetch: fake(PRS), now: NOW, env: {}, log: (l) => lines.push(l), error: () => {} });
  const counts = lines[0].match(/opened (\d+), merged unedited (\d+), merged after edits (\d+), closed unmerged (\d+), still open (\d+)/).slice(1);
  assert.deepEqual(counts, ['4', '1', '1', '1', '1']);
  assert.deepEqual([...out.matchAll(/^- [A-Z][a-z ]+: (\d+)$/gm)].map((m) => m[1]), counts);
});

test('each pull request has its link and outcome, and only merged packages count as upgraded', async () => {
  const { out } = await report(FEB, fake(PRS));
  assert.match(out, /^\| \[#2\]\(https:\/\/github\.com\/o\/a\/pull\/2\) \| merged unedited \| `lodash@4\.17\.21` \(lowest fixed version\), `@a\/b@1\.2\.3` \(lowest fixed version\) \|$/m);
  assert.match(out, /^\| \[#3\]\(\S+\/pull\/3\) \| merged after edits \| `ws@8\.17\.1` \(lowest fixed version\) \|$/m);
  assert.match(out, /^\| \[#4\]\(\S+\/pull\/4\) \| closed unmerged \| `closed-one@1\.0\.0` \(lowest fixed version\) \|$/m);
  assert.match(out, /^\| \[#5\]\(\S+\/pull\/5\) \| still open \| not recorded \|$/m);
  assert.doesNotMatch(out, /pull\/6\b/);
  const upgraded = out.split('\n').find((l) => l.startsWith('Packages upgraded'));
  // Newest pull request first, as GitHub sends them; the fake here does not sort.
  assert.match(upgraded, /`ws@8\.17\.1`.*`lodash@4\.17\.21`/);
  assert.doesNotMatch(upgraded, /closed-one/);
});

test('one opened earlier is listed once, marked, when it was merged or closed in the month or is still open', async () => {
  const body = '<!-- ringosec late@1.0.1 -->\n- [GHSA-2222-cfgh-jmpq](https://osv.dev/vulnerability/GHSA-2222-cfgh-jmpq), HIGH';
  const prs = [
    pr(10, '2026-02-03T00:00:00Z', merged),
    pr(11, '2026-01-30T00:00:00Z', { merged_at: '2026-02-02T00:00:00Z', body }),
    pr(12, '2026-01-20T00:00:00Z', { closed_at: '2026-02-05T00:00:00Z' }),
    pr(13, '2025-10-01T00:00:00Z', { state: 'open' }),
    pr(14, '2026-01-10T00:00:00Z', { merged_at: '2026-01-31T23:59:59Z' }),
    pr(15, '2026-01-10T00:00:00Z', { closed_at: '2026-01-12T00:00:00Z' }),
    pr(16, '2026-01-10T00:00:00Z', { merged_at: '2026-03-01T00:00:00Z' }),
  ];
  const { out } = await report(FEB, fake(prs));
  const table = out.split('### Merged pull requests')[0].split('\n').filter((l) => l.startsWith('| [#'));
  assert.deepEqual(table.map((l) => l.match(/^\| \[#(\d+)\]\([^)]+\)( \(opened [\d-]+\))? \| ([^|]+) \|/).slice(1)), [
    ['10', undefined, 'merged unedited'],
    ['11', ' (opened 2026-01-30)', 'merged unedited'],
    ['12', ' (opened 2026-01-20)', 'closed unmerged'],
    ['13', ' (opened 2025-10-01)', 'still open'],
  ]);
  assert.match(out, /^- Opened: 1\n- Opened earlier: 3$/m);
  assert.match(out, /^Packages upgraded.*`late@1\.0\.1`/m);
  assert.match(out, /pull\/11\) \| 3 days \| .*GHSA-2222-cfgh-jmpq/);
  assert.match(out, /^Listed are those opened, merged or closed in this month, and older ones that are still open/m);
});

test('pages last updated before the month are not read', async () => {
  const asked = [];
  const { code, out } = await report(FEB, async (url) => {
    asked.push(url);
    if (url.includes('state=open')) return Response.json([]);
    if (url.includes('/commits')) return Response.json([commit(BOT)]);
    assert.ok(!url.includes('page=3'), url);
    const first = !url.includes('&page=2');
    const page = first ? [pr(1, '2026-01-30T00:00:00Z', { ...merged, updated_at: '2026-02-20T00:00:00Z' })]
      : [pr(2, '2026-01-02T00:00:00Z', { merged_at: '2026-01-03T00:00:00Z', updated_at: '2026-01-03T00:00:00Z' })];
    const next = `https://api.github.com/repos/o/a/pulls?state=all&page=${first ? 2 : 3}`;
    return Response.json(page, { headers: { link: `<${next}>; rel="next"` } });
  });
  assert.equal(code, 0);
  assert.match(out, /pull\/1\)/);
  assert.equal(asked.filter((u) => u.includes('state=all')).length, 2);
});

test('a pull request opened this week is counted by what happened to it', async () => {
  const { out } = await report(FEB, fake([pr(7, '2026-02-27T00:00:00Z', merged)]));
  assert.match(out, /^- Merged unedited: 1$/m);
});

test('a month with no pull request says so', async () => {
  const { code, out } = await report(['--repo', 'o/a', '--month', '2025-12'], fake(PRS));
  assert.equal(code, 0);
  assert.match(out, /No weekly fix pull request was opened in 2025-12, and there is no older one to list\./);
  assert.doesNotMatch(out, /\|/);
});

test('text from the pull request cannot make links, mentions or table cells', async () => {
  const { out } = await report(FEB, fake([pr(2, '2026-02-02T00:00:00Z', { ...merged, body: '<!-- ringosec a|b`@everyone [x](https://evil.example) <img> -->' })]));
  const row = out.split('\n').find((l) => l.includes('/pull/2'));
  assert.equal(row.match(/\|/g).length, 4);
  assert.doesNotMatch(row.replace(/(`+).*?[^`]\1(?!`)/g, ''), /@everyone|evil|<img|\[x\]/);
});

test('an API error prints no report', async () => {
  for (const fail of [(p) => p.endsWith('/pulls'), (p) => p.endsWith('/3/commits')]) {
    const r = await report(FEB, fake(PRS, fail));
    assert.deepEqual([r.code, r.out], [2, '']);
    assert.match(r.err, /502/);
  }
});

test('bad arguments and a month that has not started are refused', async () => {
  for (const args of [[], ['--repo', 'o/a'], ['--repo', 'o', '--month', '2026-02'], ['--repo', 'o/a', '--month', '2026-13'], ['--repo', 'o/a', '--month', '2026-04']]) {
    const r = await report(args, () => assert.fail('no request expected'));
    assert.deepEqual([r.code, r.out], [2, ''], args.join(' '));
  }
});

test('a major upgrade is marked in both tables and counted in the totals', async () => {
  const head = { ref: 'ringosec/major', repo: { full_name: 'o/a' } };
  const { code, out, err } = await report(FEB, fake([pr(20, '2026-02-03T00:00:00Z', merged), pr(21, '2026-02-04T00:00:00Z', { ...merged, head }), pr(22, '2026-02-05T00:00:00Z', { head })]));
  assert.equal(code, 0, err);
  assert.match(out, /^- Opened: 3\n- Of all these, major upgrades: 2$/m);
  assert.deepEqual(out.match(/^\| \[#\d+\]\S+( \(major upgrade\))? \|/gm).map((l) => [l.match(/#(\d+)/)[1], l.includes('major upgrade')]),
    [['22', true], ['21', true], ['20', false], ['21', true], ['20', false]]);
});
