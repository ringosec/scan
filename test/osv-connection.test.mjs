// A connection to OSV that fails once does not fail the run; one that keeps failing still does.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { lookupAdvisories } from '../src/advisories.mjs';

const PACKAGES = [{ name: 'alpha', version: '1.0.0', direct: true }];
const VULN = { id: 'GHSA-test-test-test', database_specific: { severity: 'HIGH' }, affected: [] };

// Closes the connection without an answer when drop(path, n) is true for the n-th request to that path.
async function osv(drop, run) {
  const seen = { batch: 0, detail: 0 };
  const server = createServer((req, res) => {
    const path = req.url === '/v1/querybatch' ? 'batch' : 'detail';
    if (drop(path, ++seen[path])) return req.socket.destroy();
    res.end(JSON.stringify(path === 'batch' ? { results: [{ vulns: [{ id: VULN.id }] }] } : VULN));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
  return seen;
}

test('each first connection dropped: tried again, with a normal result', async () => {
  const seen = await osv((path, n) => n === 1, async (api) => {
    assert.deepEqual((await lookupAdvisories(PACKAGES, api)).map((a) => [a.id, a.severity]), [[VULN.id, 'HIGH']]);
  });
  assert.deepEqual(seen, { batch: 2, detail: 2 });
});

test('every connection dropped: three tries, then the same error as before', async () => {
  const seen = await osv(() => true, (api) => assert.rejects(lookupAdvisories(PACKAGES, api), /^Error: cannot reach OSV \([A-Z_]+\)$/));
  assert.deepEqual(seen, { batch: 3, detail: 0 });
});

for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED']) {
  test(`${code} once: tried again`, async (t) => {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      if (requests++ === 0) throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
      return Response.json({ results: [{}] });
    });
    assert.deepEqual(await lookupAdvisories(PACKAGES, 'http://osv.invalid'), []);
    assert.equal(requests, 2);
  });
}

test('partial (the hook): a dropped detail request is tried once', async () => {
  const seen = await osv((path) => path === 'detail', async (api) => {
    assert.deepEqual((await lookupAdvisories(PACKAGES, api, { partial: true })).map((a) => [a.id, a.unchecked]), [[VULN.id, true]]);
  });
  assert.deepEqual(seen, { batch: 1, detail: 1 });
});
