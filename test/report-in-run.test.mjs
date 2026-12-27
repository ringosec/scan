// Last month's report in the plan job's summary. The plan step is the real one, on a lockfile with nothing to fix;
// GitHub and OSV are stand-ins.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'ringosec-report-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const BOT = { login: 'github-actions[bot]', id: 41898282 };
const PR = {
  number: 5, created_at: '2026-02-09T09:00:00Z', merged_at: '2026-02-10T09:00:00Z', state: 'closed', user: BOT,
  body: '<!-- ringosec lodash@4.17.21 -->', head: { ref: 'ringosec/fix', repo: { full_name: 'o/r' } },
};
const COMMIT = {
  author: BOT, committer: { login: 'web-flow' }, parents: [{}],
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } },
};

// The report is the only reader of state=all.
const isReport = (url) => url.includes('state=all') || /\/pulls\/\d+\/commits/.test(url);

async function plan(t, { day = 3, event = 'schedule', prs = [PR], path = '.', report, seconds, broken } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 2, day, 9) });
  const dir = mkdtempSync(join(tmp, 'repo-'));
  const at = join(dir, path);
  mkdirSync(at, { recursive: true });
  const root = { name: 'a', version: '1.0.0' };
  writeFileSync(join(at, 'package.json'), JSON.stringify(root));
  writeFileSync(join(at, 'package-lock.json'), JSON.stringify({ ...root, lockfileVersion: 3, packages: { '': root } }));
  if (broken) writeFileSync(join(at, 'package-lock.json'), 'not json');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    if (!url.startsWith('https://api.github.com/')) return Response.json({ results: [] });
    calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    if (isReport(url) && report) return report(init);
    if (url.includes('state=all')) return Response.json(prs);
    if (url.includes('/pulls/5/commits')) return Response.json([COMMIT]);
    return Response.json(url.endsWith('/repos/o/r') ? { default_branch: 'main' } : []);
  });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(String(line)));
  const summary = join(dir, 'summary.md');
  writeFileSync(summary, '');
  const before = process.exitCode;
  await runFix({
    RINGOSEC_MODE: 'plan', RINGOSEC_DRY_RUN: 'false', RINGOSEC_PLAN_FILE: join(dir, 'out/plan.json'), GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_STEP_SUMMARY: summary, GITHUB_WORKSPACE: dir, INPUT_PATH: path, GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: 'main',
    GITHUB_SHA: 'b'.repeat(40), GITHUB_TOKEN: 'secret-token', GITHUB_EVENT_NAME: event, ...(seconds && { RINGOSEC_REPORT_SECONDS: seconds }),
  });
  const code = process.exitCode;
  process.exitCode = before;
  t.mock.restoreAll();
  t.mock.timers.reset();
  return { text: readFileSync(summary, 'utf8'), log: lines.join('\n'), calls, code };
}

const TITLE = '## Weekly fix, 2026-02: o/r';

test('the first scheduled run of a month adds last month\'s report after the plan\'s own text', async (t) => {
  const { text, calls, code } = await plan(t);
  assert.ok(text.startsWith('ringosec: no PR: '), text);
  assert.ok(text.indexOf(TITLE) > 0, text);
  assert.match(text, /\| \[#5\]\(https:\/\/github\.com\/o\/r\/pull\/5\) \| merged unedited \|/);
  assert.equal(code, undefined);
  // contents: read and pull-requests: read are enough for every call.
  for (const call of calls) assert.match(call, /^GET \/repos\/o\/r(\/pulls(\/\d+\/(commits|files))?|\/commits\/\w+)?$/);
});

test('it covers the whole repository and says so, also from another folder', async (t) => {
  const { text } = await plan(t, { path: 'web' });
  assert.match(text, /## Weekly fix, 2026-02: o\/r\n\nThis covers every weekly fix pull request in the repository/);
});

for (const [name, options] of [
  ['a scheduled run on day 8', { day: 8 }],
  ['a run started by hand', { event: 'workflow_dispatch' }],
]) {
  test(`${name} does not write it or ask for it`, async (t) => {
    const { text, calls } = await plan(t, options);
    assert.doesNotMatch(text, /## Weekly fix/);
    assert.match(text, /^ringosec: no PR: /);
    assert.ok(!calls.some((c) => c.endsWith('/commits')), calls.join('\n'));
  });
}

test('a month with no weekly PR writes nothing', async (t) => {
  const quiet = await plan(t, { day: 8 });
  const { text } = await plan(t, { prs: [{ ...PR, created_at: '2026-01-30T09:00:00Z', merged_at: '2026-01-31T09:00:00Z' }, { ...PR, created_at: '2026-03-02T09:00:00Z' }] });
  assert.equal(text, quiet.text);
});

test('a plan that fails still writes the report, and the run fails with its own error', async (t) => {
  const alone = await plan(t, { broken: true, day: 8 });
  const { text, log, code } = await plan(t, { broken: true });
  assert.ok(text.includes(TITLE), text);
  assert.equal(code, 1);
  const errors = (l) => l.split('\n').filter((x) => x.startsWith('::error'));
  assert.equal(errors(log).length, 1);
  assert.deepEqual(errors(log).map((l) => l.replace(/repo-\w+/g, '')), errors(alone.log).map((l) => l.replace(/repo-\w+/g, '')));
});

test('an API error adds one line and changes nothing else', async (t) => {
  const quiet = await plan(t, { day: 8 });
  const failed = await plan(t, { report: () => Response.json({ message: 'down\n::error::x' }, { status: 502 }) });
  assert.ok(failed.text.startsWith(quiet.text));
  const added = failed.text.slice(quiet.text.length).trim();
  assert.match(added, /^ringosec: last month's report is missing: .*502/);
  assert.equal(added.split('\n').length, 1);
  assert.doesNotMatch(failed.log, /^::error/m);
  assert.equal(failed.code, undefined);
});

test('a slow API stops at the limit', { timeout: 20_000 }, async (t) => {
  const never = ({ signal }) => new Promise((_, no) => { signal.addEventListener('abort', () => no(signal.reason)); });
  const { text, code } = await plan(t, { report: never, seconds: '1' });
  assert.match(text, /^ringosec: last month's report is missing: /m);
  assert.equal(code, undefined);
});
