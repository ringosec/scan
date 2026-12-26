// A repository rule can refuse our branch. The open job says which setting it is, and the plan job warns
// before the tests run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';
import { openFixPr } from '../src/fix/open.mjs';

const RULE = 'A rule in Settings > Rules stops GitHub Actions from creating or updating branches that start with ringosec/: '
  + 'leave those branches out of that rule.';
const VIOLATION = 'Repository rule violations found';

// A fake GitHub for the open job. `refuse` names the step that answers with `message`.
async function open(refuse, message = VIOLATION, status = 422) {
  const calls = [];
  const planText = JSON.stringify({ group: { 'package.json': '{}', 'package-lock.json': '{}' }, leaveOneOut: [] });
  const fetch = async (url, { method = 'GET', body } = {}) => {
    const path = new URL(url).pathname.replace('/repos/o/r', '') || '/';
    let step = `${method} ${path}`;
    if (path === '/graphql') step = body.includes('createCommitOnBranch') ? 'commit' : 'move';
    else if (step === 'POST /git/refs') step = 'ref';
    calls.push(step);
    if (step === refuse) {
      return step === 'ref' ? Response.json({ message }, { status }) : Response.json({ errors: [{ message }] });
    }
    if (path.startsWith('/git/ref/')) return Response.json({ message: 'Not Found' }, { status: 404 });
    if (path === '/pulls') return Response.json([]);
    return Response.json({ node_id: 'R', data: { createCommitOnBranch: { commit: { oid: 'c'.repeat(40) } } } });
  };
  const error = await openFixPr({
    planText, planSha256: createHash('sha256').update(planText).digest('hex'), index: 0, repo: 'o/r', base: 'main',
    baseSha: 'b'.repeat(40), title: 'T', body: 'B', token: 'sekret', api: 'http://127.0.0.1:1', fetch,
  }).then(() => assert.fail('it did not throw'), (e) => e);
  return { message: error.message, calls };
}

const removed = (calls) => calls.some((c) => c.startsWith('DELETE /git/refs/heads/ringosec/fix-staging-'));

test('refused at the first ref: the error names the setting', async () => {
  for (const status of [422, 403]) {
    const r = await open('ref', VIOLATION, status);
    assert.equal(r.message, `GitHub POST /repos/o/r/git/refs: ${status} ${VIOLATION} ${RULE}`);
  }
});

for (const step of ['commit', 'move']) {
  test(`refused at the ${step}: the error names the setting and the staging branch is removed`, async () => {
    const r = await open(step);
    assert.equal(r.message, `GitHub GraphQL: ${VIOLATION} ${RULE}`);
    assert.ok(removed(r.calls), r.calls.join('\n'));
  });
}

test('another 422 keeps its text', async () => {
  const r = await open('ref', 'Reference already exists');
  assert.equal(r.message, 'GitHub POST /repos/o/r/git/refs: 422 Reference already exists');
});

// The plan job, with the real npm CLI against a fake registry on 127.0.0.1.
const tmp = mkdtempSync(join(tmpdir(), 'ringosec-rules-'));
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

// `rules` answers GET /rules/branches/{name}.
async function plan(t, rules, dryRun = 'false') {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  const at = (name) => join(dir, name);
  const json = (name, value) => writeFileSync(at(name), JSON.stringify(value));
  json('package.json', { name: 'app', version: '1.0.0', dependencies: { alpha: '^1.0.0' } });
  json('package-lock.json', {
    name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { alpha: '^1.0.0' } },
      'node_modules/alpha': { version: '1.0.0', resolved: `${base}/alpha/-/alpha-1.0.0.tgz` },
    },
  });
  writeFileSync(at('.npmrc'), `registry=${base}/\n`);
  json('event.json', { repository: { default_branch: 'main' } });
  writeFileSync(at('summary'), '');
  writeFileSync(at('output'), '');
  const logged = [], asked = [];
  const real = globalThis.fetch;
  t.mock.method(console, 'log', (line) => logged.push(line));
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === '127.0.0.1') return real(url, init);
    if (pathname === '/v1/querybatch') {
      return Response.json({ results: JSON.parse(init.body).queries.map((q) => (q.version === '1.0.0' ? { vulns: [{ id: 'GHSA-a' }] } : {})) });
    }
    if (pathname === '/v1/vulns/GHSA-a') {
      const events = [{ introduced: '0' }, { fixed: '1.0.1' }];
      return Response.json({ id: 'GHSA-a', affected: [{ package: { ecosystem: 'npm', name: 'alpha' }, ranges: [{ type: 'SEMVER', events }] }] });
    }
    assert.equal(hostname, 'api.github.com');
    if (pathname.includes('/git/ref/')) return Response.json({}, { status: 404 }); // no ringosec branch yet
    const [, branch] = pathname.split('/rules/branches/');
    if (!branch) return Response.json([]);
    asked.push(branch);
    return rules(branch);
  });
  const before = process.exitCode;
  await runFix({
    RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: at('plan.json'), RINGOSEC_DRY_RUN: dryRun, GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'a'.repeat(40), GITHUB_REF_NAME: 'main', GITHUB_EVENT_PATH: at('event.json'), GITHUB_TOKEN: 't',
    GITHUB_STEP_SUMMARY: at('summary'), GITHUB_OUTPUT: at('output'),
  });
  const failed = process.exitCode !== before;
  process.exitCode = before;
  t.mock.restoreAll();
  assert.equal(failed, false, logged.join('\n'));
  assert.match(readFileSync(at('output'), 'utf8'), /^plan-sha256=[0-9a-f]{64}$/m);
  return { log: logged.join('\n'), summary: readFileSync(at('summary'), 'utf8'), asked };
}

const PLANNED = 'ringosec: 1 upgrade(s) to test';

test('a rule on the staging name or the branch: the plan job warns, also in a dry run, and goes on', async (t) => {
  for (const [type, hit, dryRun] of [['creation', /-staging-/, 'false'], ['update', /fix$/, 'true'], ['non_fast_forward', /fix$/, 'false']]) {
    const r = await plan(t, (branch) => Response.json(hit.test(branch) ? [{ type, ruleset_source: '::error::x' }] : []), dryRun);
    assert.equal(r.summary, `\n${RULE}\n`, type);
    assert.equal(r.log, `::warning title=ringosec::${RULE}\n${PLANNED}`, type);
    assert.ok(r.asked.includes('ringosec/fix'), r.asked.join());
  }
});

test('no rule that stops us, or a rules call that fails: the output is unchanged', async (t) => {
  const answers = [
    () => Response.json([]),
    () => Response.json([{ type: 'deletion' }, { type: 'pull_request' }]),
    () => Response.json({ message: 'Not Found' }, { status: 404 }),
    () => Promise.reject(new Error('offline')),
  ];
  for (const rules of answers) {
    const r = await plan(t, rules);
    assert.deepEqual([r.log, r.summary], [PLANNED, '']);
    assert.ok(r.asked.length, 'the rules were not asked');
  }
});
