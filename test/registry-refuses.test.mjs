// A registry that refuses one package costs only that package; one that fails stops the run in plain words.
// The real npm CLI against a fake registry on 127.0.0.1. No internet.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'registry-refuses-test-'));
const PATH = process.env.PATH;
const REFUSED = 'the registry refused to show this package';
// 1.0.1 of `needs` brings in `hidden`.
const registry = {
  one: { '1.0.0': {}, '1.0.1': {} },
  two: { '1.0.0': {}, '1.0.1': {} },
  needs: { '1.0.0': {}, '1.0.1': { dependencies: { hidden: '1.0.0' } } },
  hidden: { '1.0.0': {} },
};
let server, base;
let answers = {}; // name -> status, or 'none' for a request that never gets an answer

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/querybatch') return send({ results: JSON.parse(body).queries.map(() => ({})) });
    const name = decodeURIComponent(req.url.slice(1).split('?')[0]);
    if (answers[name] === 'none') return;
    if (answers[name]) return send({ error: 'SECRET-TEXT from the registry' }, answers[name]);
    const all = registry[name];
    if (!all) return send({ error: 'Not found' }, 404);
    send({
      name,
      'dist-tags': { latest: Object.keys(all).at(-1) },
      versions: Object.fromEntries(Object.entries(all).map(([v, extra]) => [v, { name, version: v, ...extra, dist: {
        tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}`,
      } }])),
      time: Object.fromEntries(Object.keys(all).map((v) => [v, '2026-01-01T00:00:00.000Z'])),
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  // The real npm, without its minutes of retries. `npm view stopped` ends like one that ran into our time limit.
  const real = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  const bin = mkdtempSync(join(tmp, 'bin-'));
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\n[ "$1 $2" = "view stopped" ] && kill -TERM $$\nexec '${real}' "$@" --fetch-retries=0 --fetch-timeout=5000\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${PATH}`;
});

after(() => {
  process.env.PATH = PATH;
  server?.closeAllConnections();
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => { answers = {}; });

// Plans 1.0.0 -> 1.0.1 for each name, with the given answers from the registry.
async function plan(names, given, cap) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  const manifest = { name: 'app', version: '1.0.0', dependencies: Object.fromEntries(names.map((n) => [n, '1.0.0'])) };
  writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': manifest,
    ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, {
      version: '1.0.0', resolved: `${base}/${n}/-/${n}-1.0.0.tgz`, integrity: `sha512-${createHash('sha512').update(`${n}@1.0.0`).digest('base64')}`,
    }])),
  } }));
  answers = given;
  const lookup = async () => names.map((name) => ({
    package: name, version: '1.0.0', id: `GHSA-${name}`, severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 'bad',
  }));
  return planFix({ repo, cap, lookup, registry: base, osv: base, cache: mkdtempSync(join(tmp, 'cache-')), now: new Date('2026-06-01T00:00:00Z') });
}
const reasons = (listed) => listed.map((p) => [p.name, p.reason]);

for (const status of [401, 403]) {
  test(`${status} for one package leaves out only that one`, { timeout: 180_000 }, async () => {
    const out = await plan(['one', 'two'], { one: status });
    assert.deepEqual(out.plan?.upgrades.map((u) => u.name), ['two']);
    assert.deepEqual(reasons(out.plan.listed), [['one', REFUSED]]);
  });
}

test('refused for every package: no plan, and one plain reason', { timeout: 180_000 }, async () => {
  const out = await plan(['one', 'two'], { one: 401, two: 403 });
  assert.match(out.nothing, /registry asks for a login.*no secret/);
  assert.deepEqual(reasons(out.listed), [['one', REFUSED], ['two', REFUSED]]);
});

test('refused packages that fill the PR do not hold back the next one', { timeout: 180_000 }, async () => {
  const out = await plan(['one', 'two'], { one: 401 }, 1);
  assert.deepEqual(out.plan?.upgrades.map((u) => u.name), ['two']);
  const none = await plan(['one', 'two'], { one: 401, two: 401 }, 1);
  assert.match(none.nothing, /registry asks for a login/);
});

test('an upgrade that brings in a refused package is the only one left out', { timeout: 180_000 }, async () => {
  const out = await plan(['needs', 'two'], { hidden: 403 });
  assert.deepEqual(out.plan?.upgrades.map((u) => u.name), ['two']);
  assert.deepEqual(reasons(out.plan.listed), [['needs', 'the registry refused to show one of its dependencies']]);
});

for (const [what, name, answer] of [['a 500', 'one', 500], ['no answer', 'one', 'none'], ['npm stopped by our time limit', 'stopped', undefined]]) {
  test(`${what} stops the run in plain words`, { timeout: 180_000 }, async () => {
    await assert.rejects(plan([name, 'two'], { [name]: answer }), (e) => {
      assert.match(e.message, /^the npm registry did not answer/);
      assert.doesNotMatch(e.message, /npm view|Command failed|SECRET-TEXT|127\.0\.0\.1/);
      return true;
    });
  });
}

test('a 500 while an upgrade is resolved stops the run in the same words', { timeout: 180_000 }, async () => {
  await assert.rejects(plan(['needs', 'two'], { hidden: 500 }), /^Error: the npm registry did not answer/);
});

test('a package that is not in the registry is still named as that', { timeout: 180_000 }, async () => {
  const out = await plan(['one', 'two'], { one: 404 });
  assert.deepEqual(out.plan?.upgrades.map((u) => u.name), ['two']);
  assert.deepEqual(reasons(out.plan.listed), [['one', 'not published in the registry']]);
});
