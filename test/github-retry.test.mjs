// A read from GitHub is tried again after a short failure; a write is sent once. The waits do not really pass.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';
import { openFixPr } from '../src/fix/open.mjs';

const TOKEN = 'ghs_test_value_not_real';
const [BASE, NEW] = ['b', 'c'].map((c) => c.repeat(40));
const DOWN = () => Response.json({ message: `bad gateway ${TOKEN}` }, { status: 502 });

// `bad` maps "METHOD /path" to the answers that come first; after those GitHub works, and has no branch and no PR.
async function open(t, bad = {}) {
  const calls = [], waits = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (done, ms) => {
    waits.push(ms);
    return real(done, 0);
  });
  const fetch = async (url, { method, body, signal }) => {
    const path = new URL(url).pathname.replace('/repos/o/r', '') || '/';
    const key = `${method} ${path}`;
    calls.push(key);
    assert.equal(signal.aborted, false);
    const first = bad[key]?.shift();
    if (first) return first();
    if (path === '/graphql') return Response.json({ data: body.includes('createCommitOnBranch') ? { createCommitOnBranch: { commit: { oid: NEW } } } : { updateRefs: {} } });
    if (method === 'POST' && path === '/pulls') return Response.json({ number: 7, html_url: 'https://github.com/o/r/pull/7' }, { status: 201 });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/pulls') return Response.json([]);
    if (path === '/') return Response.json({ node_id: 'R' });
    return method === 'POST' ? Response.json({}, { status: 201 }) : Response.json({ message: 'Not Found' }, { status: 404 });
  };
  const planText = JSON.stringify({ group: { 'package.json': '{}\n', 'package-lock.json': 'lock\n' }, leaveOneOut: [] });
  let out, error;
  try {
    out = await openFixPr({
      planText, planSha256: createHash('sha256').update(planText).digest('hex'), index: '0', repo: 'o/r', base: 'main', baseSha: BASE,
      title: 'T', body: 'B', token: TOKEN, api: 'http://127.0.0.1:1', fetch,
    });
  } catch (e) {
    error = e.message;
  }
  t.mock.restoreAll();
  return { out, error, waits, count: (key) => calls.filter((c) => c === key).length };
}

const failed = () => { throw new TypeError(`fetch failed ${TOKEN}`); };
const status = (code, headers) => () => Response.json({ message: 'no' }, { status: code, headers });

test('a read that fails for a moment does not lose the PR', async (t) => {
  const clean = await open(t);
  assert.equal(clean.error, undefined);
  const reads = clean.count('GET /pulls');
  for (const first of [DOWN, failed, status(429)]) {
    const r = await open(t, { 'GET /pulls': [first] });
    assert.deepEqual([r.error, r.out], [undefined, clean.out]);
    assert.equal(r.count('GET /pulls'), reads + 1);
    assert.deepEqual(r.waits, [1000]);
  }
});

test('three failures stop the run with the same message as before, without the token', async (t) => {
  const r = await open(t, { 'GET /pulls': [DOWN, DOWN, DOWN] });
  assert.match(r.error, /^GitHub GET \/repos\/o\/r\/pulls\S*: 502 bad gateway \*\*\*$/);
  assert.equal(r.count('GET /pulls'), 3);
  assert.deepEqual(r.waits, [1000, 3000]);
  const lost = await open(t, { 'GET /pulls': [failed, failed, failed] });
  assert.match(lost.error, /^GitHub GET \/repos\/o\/r\/pulls\S* failed: fetch failed \*\*\*$/);
});

test('an answer that will not change is not asked for again', async (t) => {
  for (const code of [401, 403, 404, 422]) {
    const r = await open(t, { 'GET /pulls': [status(code)] });
    assert.match(r.error, new RegExp(`: ${code} no$`));
    assert.deepEqual([r.count('GET /pulls'), r.waits], [1, []]);
  }
});

test('Retry-After is followed when it is short; a long one stops the run', async (t) => {
  const short = await open(t, { 'GET /pulls': [status(429, { 'retry-after': '5' })] });
  assert.deepEqual([short.error, short.waits], [undefined, [5000]]);
  const long = await open(t, { 'GET /pulls': [status(429, { 'retry-after': '3600' })] });
  assert.match(long.error, /: 429 no$/);
  assert.deepEqual([long.count('GET /pulls'), long.waits], [1, []]);
});

test('a write is sent once, whatever comes back', async (t) => {
  for (const key of ['POST /pulls', 'POST /git/refs', 'POST /graphql']) {
    const good = (await open(t)).count(key);
    const r = await open(t, { [key]: [DOWN] });
    assert.match(r.error, /502/, key);
    assert.ok(r.count(key) <= good, key);
    assert.deepEqual(r.waits, [], key);
  }
  assert.equal((await open(t, { 'POST /pulls': [DOWN] })).count('POST /pulls'), 1);
});

test('the plan job survives one failed read of the closed PRs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), '{"name":"app","version":"1.0.0"}');
  writeFileSync(join(dir, 'package-lock.json'), '{"name":"app","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"app","version":"1.0.0"}}}');
  writeFileSync(join(dir, 'summary'), '');
  const real = globalThis.setTimeout, code = process.exitCode, logged = [];
  let closed = 0;
  t.mock.method(globalThis, 'setTimeout', (done, ms) => real(done, ms === 1000 ? 0 : ms));
  t.mock.method(console, 'log', (line) => logged.push(line));
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (new URL(url).searchParams.get('state') === 'closed' && (closed += 1) === 1) return DOWN();
    return Response.json([]);
  });
  await runFix({
    RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: join(dir, 'plan.json'), RINGOSEC_DRY_RUN: 'true', GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: 'main', GITHUB_SHA: BASE, GITHUB_TOKEN: TOKEN, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
  });
  const bad = process.exitCode !== code;
  process.exitCode = code;
  t.mock.restoreAll();
  assert.equal(bad, false, logged.join('\n'));
  assert.equal(closed, 2);
  assert.match(readFileSync(join(dir, 'summary'), 'utf8'), /^ringosec: no PR: /);
});
