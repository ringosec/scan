// Team plan lookup shared by scan and fix mode. Stubbed fetch or a dead local port; never ringosec.com.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const load = async () => (await import('../src/entitlement.mjs')).entitlement;

const stub = (answer) => {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, opts });
    return answer();
  };
  return { calls, fetch };
};
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status });

test('public repo: no call', async () => {
  const entitlement = await load();
  const s = stub(json({ active: false }));
  assert.equal(await entitlement({ isPrivate: false, org: 'acme', fetch: s.fetch }), 'skipped');
  assert.equal(await entitlement({ isPrivate: true, org: undefined, fetch: s.fetch }), 'skipped');
  assert.equal(s.calls.length, 0);
});

test('inactive: one call that sends only the owner name, with a timeout', async () => {
  const entitlement = await load();
  const s = stub(json({ org: 'a&b', active: false, repos: 0 }));
  assert.equal(await entitlement({ isPrivate: true, org: 'a&b', fetch: s.fetch }), 'inactive');
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].url, 'https://ringosec.com/api/entitlement?org=a%26b');
  assert.deepEqual(Object.keys(s.calls[0].opts), ['signal']);
  assert.ok(s.calls[0].opts.signal instanceof AbortSignal);
});

test('active, from the given API base', async () => {
  const entitlement = await load();
  const s = stub(json({ org: 'acme', active: true, repos: 2 }));
  assert.equal(await entitlement({ isPrivate: true, org: 'acme', api: 'http://stub', fetch: s.fetch }), 'active');
  assert.equal(s.calls[0].url, 'http://stub/api/entitlement?org=acme');
});

test('request fails: unknown, never a throw', async () => {
  const entitlement = await load();
  const failures = {
    network: () => { throw new TypeError('fetch failed'); },
    'HTTP 500': json({ active: false }, 500),
    'not JSON': () => new Response('<html>'),
    'JSON null': json(null),
  };
  for (const [name, answer] of Object.entries(failures)) {
    assert.equal(await entitlement({ isPrivate: true, org: 'acme', fetch: stub(answer).fetch }), 'unknown', name);
  }
});

test('the built Action still scans a private repo when the lookup fails', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'plan-'));
  try {
    const event = join(tmp, 'event.json');
    writeFileSync(event, JSON.stringify({ repository: { private: true } }));
    const stdout = execFileSync(process.execPath, ['dist/index.mjs'], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_WORKSPACE: tmp, GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY_OWNER: 'acme', RINGOSEC_API: 'http://127.0.0.1:1', INPUT_PATH: resolve('example'), 'INPUT_FAIL-ON': 'none', GITHUB_OUTPUT: join(tmp, 'out') },
    });
    assert.match(stdout, /could not check the Team plan; scanning anyway/);
    assert.match(stdout, /ringosec: 1 finding\(s\)/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('node24: the Action runtime and the bundle target', () => {
  assert.match(readFileSync('action.yml', 'utf8'), /^\s+using: node24$/m);
  assert.match(JSON.parse(readFileSync('package.json', 'utf8')).scripts.build, /--target=node24 /);
});
