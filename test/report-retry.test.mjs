// The monthly report runs once a month: one failed read from GitHub must not lose it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monthlyReport } from '../src/fix/report.mjs';

const TOKEN = 'secret-token';
const PR = {
  number: 5, created_at: '2026-02-09T09:00:00Z', merged_at: null, state: 'open', user: { login: 'github-actions[bot]', id: 41898282 },
  body: '<!-- ringosec lodash@4.17.21 -->', head: { ref: 'ringosec/fix', repo: { full_name: 'o/r' } },
};

// Answers in order, the last one again and again. A function is called, so it can throw.
function github(...answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(init);
    const answer = answers[Math.min(calls.length, answers.length) - 1];
    return typeof answer === 'function' ? answer(init) : Response.json(answer.body, { status: answer.status ?? 200 });
  };
  return { calls, run: () => monthlyReport('o/r', '2026-02', { token: TOKEN, fetch }) };
}
const BAD = { status: 502, body: { message: `Bad gateway ${TOKEN}` } };

test('one bad answer from GitHub, then a good one, gives the report', async () => {
  const { calls, run } = github(BAD, { body: [PR] });
  assert.match(await run(), /\| \[#5\]/);
  assert.ok(calls.length >= 2);
});

test('one lost connection, then a good answer, gives the report', async () => {
  const { run } = github(() => { throw new TypeError('fetch failed'); }, { body: [PR] });
  assert.match(await run(), /\| \[#5\]/);
});

test('a bad answer every time still ends with an error', async () => {
  const { calls, run } = github({ status: 502, body: { message: 'Bad gateway' } });
  await assert.rejects(run, /^Error: GitHub GET https:\/\/api\.github\.com\/repos\/o\/r\/pulls\S*: 502 Bad gateway$/);
  assert.equal(calls.length, 3);
});

test('the token is not in the error', async () => {
  const { run } = github(() => { throw new TypeError(`no route for ${TOKEN}`); });
  await assert.rejects(run, (error) => /failed: +no route for \*\*\*$/.test(error.message) && !error.message.includes(TOKEN));
});

test('no try starts after the limit, also when it ends between two tries', async () => {
  const limit = new AbortController();
  let calls = 0;
  const fetch = async () => { calls++; setTimeout(() => limit.abort(new Error('time is up')), 50); return Response.json({}, { status: 502 }); };
  await assert.rejects(monthlyReport('o/r', '2026-02', { token: TOKEN, fetch, signal: limit.signal }), /time is up/);
  assert.equal(calls, 1);
});

test('a 404 is asked once', async () => {
  const { calls, run } = github({ status: 404, body: { message: 'Not Found' } });
  await assert.rejects(run, /: 404 Not Found$/);
  assert.equal(calls.length, 1);
});
