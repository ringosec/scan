// When upgrades go to the test job there may be no PR at the end, so the run's summary says what was left out.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';

// The real npm CLI against a fake registry on 127.0.0.1: alpha has a fix in 1.0.1.
const tmp = mkdtempSync(join(tmpdir(), 'ringosec-left-'));
let server, base, cache;

before(async () => {
  server = createServer((req, res) => {
    const versions = ['1.0.0', '1.0.1'].map((version) => [version, {
      name: 'alpha', version,
      dist: { tarball: `${base}/alpha/-/alpha-${version}.tgz`, integrity: `sha512-${createHash('sha512').update(version).digest('base64')}` },
    }]);
    const found = req.url.startsWith('/alpha');
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found ? {
      name: 'alpha', 'dist-tags': { latest: '1.0.1' }, versions: Object.fromEntries(versions),
      time: { '1.0.0': '2026-01-01T00:00:00.000Z', '1.0.1': '2026-01-01T00:00:00.000Z' },
    } : {}));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  cache = process.env.npm_config_cache;
  process.env.npm_config_cache = join(tmp, 'cache');
});

after(() => {
  server.closeAllConnections();
  server.close();
  if (cache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = cache;
  rmSync(tmp, { recursive: true, force: true });
});

// `major`: installed at 1.0.0, fixed only in 2.0.0. `malware`: no fixed version. The summary of one plan run.
async function plan(t, { major = [], malware = [], undeclared = [] } = {}) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  const at = (name) => join(dir, name);
  const json = (name, value) => writeFileSync(at(name), JSON.stringify(value));
  const dependencies = Object.fromEntries(['alpha', ...major, ...malware].filter((name) => !undeclared.includes(name)).map((name) => [name, '^1.0.0']));
  json('package.json', { name: 'app', version: '1.0.0', dependencies });
  json('package-lock.json', {
    name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies },
      ...Object.fromEntries(['alpha', ...major, ...malware].map((name) => [`node_modules/${name}`,
        { version: '1.0.0', resolved: `${base}/${name}/-/${name}-1.0.0.tgz` }])),
    },
  });
  writeFileSync(at('.npmrc'), `registry=${base}/\n`);
  writeFileSync(at('summary'), '');
  writeFileSync(at('output'), '');
  const logged = [], ids = ['alpha', ...major, ...malware];
  const real = globalThis.fetch;
  t.mock.method(console, 'log', (line) => logged.push(line));
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === '127.0.0.1') return real(url, init);
    if (hostname === 'api.github.com') return Response.json([]);
    assert.equal(hostname, 'api.osv.dev');
    if (pathname === '/v1/querybatch') {
      return Response.json({ results: JSON.parse(init.body).queries.map((q) => {
        const n = ids.indexOf(q.package.name);
        return n < 0 || q.version !== '1.0.0' ? {} : { vulns: [{ id: `${malware.includes(q.package.name) ? 'MAL' : 'GHSA'}-${n}` }] };
      }) });
    }
    const id = pathname.split('/').at(-1);
    const name = ids[Number(id.split('-')[1])];
    const affects = malware.includes(name) ? { versions: ['1.0.0'] }
      : { ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: major.includes(name) ? '2.0.0' : '1.0.1' }] }] };
    return Response.json({ id, affected: [{ package: { ecosystem: 'npm', name }, ...affects }] });
  });
  const code = process.exitCode;
  await runFix({
    RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: at('plan.json'), GITHUB_WORKSPACE: dir, GITHUB_REPOSITORY: 'o/r',
    GITHUB_REF_NAME: 'main', GITHUB_TOKEN: 't', GITHUB_STEP_SUMMARY: at('summary'), GITHUB_OUTPUT: at('output'),
  });
  const failed = process.exitCode !== code;
  process.exitCode = code;
  t.mock.restoreAll();
  assert.equal(failed, false, logged.join('\n'));
  assert.ok(logged.includes('ringosec: 1 upgrade(s) to test'), logged.join('\n'));
  return readFileSync(at('summary'), 'utf8');
}

const HEADING = /^## Not tested this week$/gm;

test('a package with only a major fix is in the summary with its reason', async (t) => {
  const summary = await plan(t, { major: ['beta'] });
  assert.equal(summary.match(HEADING)?.length, 1, summary);
  assert.match(summary, /`beta`.*a major version \(or 0\.x minor\) change\./);
  assert.doesNotMatch(summary, /Not in this PR/);
});

test('malware is listed once', async (t) => {
  const summary = await plan(t, { major: ['beta'], malware: ['evil'] });
  assert.equal(summary.match(HEADING)?.length, 1, summary);
  assert.equal(summary.match(/`evil`/g).length, 1, summary);
});

test('nothing left out adds nothing', async (t) => {
  assert.equal(await plan(t), '');
});

test('a package name with markup stays inside a code span', async (t) => {
  // npm takes no such name in package.json, so only the lockfile has it.
  const name = 'x<img src=y>';
  const summary = await plan(t, { major: [name], undeclared: [name] });
  assert.ok(summary.includes(`\`${name}\``), summary);
  assert.ok(!summary.replaceAll(`\`${name}\``, '').includes('<img'), summary);
});
