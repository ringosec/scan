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
  const { code, out, err } = await report(FEB, fake(PRS));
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
  assert.doesNotMatch(out, /pull\/[16]\b/);
  const upgraded = out.split('\n').find((l) => l.startsWith('Packages upgraded'));
  assert.match(upgraded, /`lodash@4\.17\.21`.*`ws@8\.17\.1`/);
  assert.doesNotMatch(upgraded, /closed-one/);
});

test('a pull request opened this week is counted by what happened to it', async () => {
  const { out } = await report(FEB, fake([pr(7, '2026-02-27T00:00:00Z', merged)]));
  assert.match(out, /^- Merged unedited: 1$/m);
});

test('a month with no pull request says so', async () => {
  const { code, out } = await report(['--repo', 'o/a', '--month', '2025-12'], fake(PRS));
  assert.equal(code, 0);
  assert.match(out, /No weekly fix pull request was opened in 2025-12\./);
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
