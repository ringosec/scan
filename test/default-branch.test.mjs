// The weekly PR goes into the default branch. A run started from another branch opens nothing, and an old PR on
// another base is named, so one wrong click cannot stop the weekly fix for good.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';
import { openFixPr } from '../src/fix/open.mjs';

const STOPPED = (name) => `it was not started from the default branch. Start it from ${name}.`;

// Runs the plan job. `event`: the event payload. `api`: the default branch GitHub answers with.
async function plan(t, { ref, event, api = 'main', dryRun = 'false' }) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-default-'));
  const before = process.exitCode;
  const logged = [];
  const calls = { repo: 0, osv: 0 };
  const at = (name) => join(dir, name);
  try {
    writeFileSync(at('package.json'), '{"name":"app"}');
    writeFileSync(at('package-lock.json'), JSON.stringify({
      lockfileVersion: 3, packages: { '': { name: 'app' }, 'node_modules/alpha': { version: '1.0.0' } },
    }));
    writeFileSync(at('event.json'), JSON.stringify(event));
    writeFileSync(at('summary'), '');
    writeFileSync(at('output'), '');
    t.mock.method(console, 'log', (line) => logged.push(line));
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === 'api.osv.dev') {
        calls.osv += 1;
        return Response.json({ results: JSON.parse(init.body).queries.map(() => ({})) });
      }
      assert.equal(hostname, 'api.github.com');
      assert.equal(init.method ?? 'GET', 'GET');
      if (pathname !== '/repos/acme/app') return Response.json([]);
      calls.repo += 1;
      return Response.json({ default_branch: api });
    });
    await runFix({
      RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: at('plan.json'), RINGOSEC_DRY_RUN: dryRun, GITHUB_WORKSPACE: dir,
      GITHUB_REPOSITORY: 'acme/app', GITHUB_REF_NAME: ref, GITHUB_EVENT_PATH: at('event.json'), GITHUB_TOKEN: 't',
      GITHUB_STEP_SUMMARY: at('summary'), GITHUB_OUTPUT: at('output'),
    });
    return {
      ...calls, failed: process.exitCode !== before, log: logged.join('\n'), summary: readFileSync(at('summary'), 'utf8'),
      planned: existsSync(at('plan.json')) || readFileSync(at('output'), 'utf8') !== '',
    };
  } finally {
    process.exitCode = before;
    t.mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
}

const payload = (name) => ({ repository: { default_branch: name } });

test('started from a feature branch: nothing is planned, the run is green, and one line names the default branch', async (t) => {
  const r = await plan(t, { ref: 'feature-x', event: payload('main') });
  assert.equal(r.failed, false, r.log);
  assert.equal(r.log, `ringosec: no PR: ${STOPPED('main')}`);
  assert.equal(r.summary, `ringosec: no PR: ${STOPPED('main')}\n`);
  assert.deepEqual([r.planned, r.osv, r.repo], [false, 0, 0]);
});

for (const name of ['main', 'trunk']) {
  test(`started from the default branch ${name}: the plan runs as before`, async (t) => {
    const r = await plan(t, { ref: name, event: payload(name) });
    assert.equal(r.failed, false, r.log);
    assert.match(r.summary, /no PR: no known advisories/);
    assert.equal(r.repo, 0);
  });
}

test('a payload without a default branch: GitHub is asked once', async (t) => {
  const event = { schedule: '0 6 * * 1' };
  const other = await plan(t, { ref: 'main', event, api: 'trunk' });
  assert.equal(other.summary, `ringosec: no PR: ${STOPPED('trunk')}\n`);
  assert.equal(other.repo, 1);
  const same = await plan(t, { ref: 'trunk', event, api: 'trunk' });
  assert.match(same.summary, /no PR: no known advisories/);
  assert.equal(same.repo, 1);
});

test('a dry run may start from any branch', async (t) => {
  const r = await plan(t, { ref: 'feature-x', event: payload('main'), dryRun: 'true' });
  assert.match(r.summary, /no PR: no known advisories/);
});

test('the workflow tells the plan job whether it is a dry run', () => {
  const [, job] = /\n {2}plan:\n([\s\S]*?)\n {2}try:\n/.exec(readFileSync(new URL('../.github/workflows/fix.yml', import.meta.url), 'utf8'));
  assert.match(job, /^ +RINGOSEC_DRY_RUN: \$\{\{ inputs\.dry-run \}\}$/m);
});

test('an open PR of ours on another base: refused with its number, its link and what to do', async () => {
  const planText = JSON.stringify({ group: { 'package.json': '{}', 'package-lock.json': '{}' }, leaveOneOut: [] });
  const methods = new Set();
  const out = await openFixPr({
    planText, planSha256: createHash('sha256').update(planText).digest('hex'), index: 0, repo: 'acme/app', base: 'main',
    baseSha: 'b'.repeat(40), title: 'T', body: 'B', token: 'x', api: 'http://127.0.0.1:1',
    fetch: async (url, { method = 'GET' } = {}) => {
      methods.add(method);
      return Response.json([{
        number: 7, html_url: 'https://github.com/acme/app/pull/7', base: { ref: 'feature-x' }, head: { repo: { full_name: 'acme/app' } },
      }]);
    },
  });
  assert.equal(out.result, 'refused');
  assert.match(out.reason, /#7 .*https:\/\/github\.com\/acme\/app\/pull\/7.*close or merge it/);
  assert.deepEqual([...methods], ['GET']);
});
