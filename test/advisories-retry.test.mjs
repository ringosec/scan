// One passing OSV error does not fail the run; a lasting one still does, and never reads as "none".
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { lookupAdvisories } from '../src/advisories.mjs';

const PACKAGES = [{ name: 'alpha', version: '1.0.0', direct: true }];

// Answers the n-th request with statuses[n] (the last one repeats); 200 means "no advisories".
async function osv(statuses, run) {
  let requests = 0;
  const server = createServer((req, res) => {
    const status = statuses[Math.min(requests++, statuses.length - 1)];
    res.writeHead(status).end(JSON.stringify({ results: [{}] }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
  return requests;
}

for (const status of [503, 429]) {
  test(`${status} then 200: retried`, async () => {
    assert.equal(await osv([status, 200], async (api) => assert.deepEqual(await lookupAdvisories(PACKAGES, api), [])), 2);
  });
}

test('503 always: three requests, then the same error as before', async () => {
  assert.equal(await osv([503], (api) => assert.rejects(lookupAdvisories(PACKAGES, api), /^Error: OSV answered HTTP 503$/)), 3);
});

test('404 is not retried', async () => {
  assert.equal(await osv([404], (api) => assert.rejects(lookupAdvisories(PACKAGES, api), /HTTP 404/)), 1);
});

test('timeout then 200: retried', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (requests++ === 0) throw new DOMException('timed out', 'TimeoutError');
    return Response.json({ results: [{}] });
  });
  assert.deepEqual(await lookupAdvisories(PACKAGES, 'http://osv.invalid'), []);
  assert.equal(requests, 2);
});
