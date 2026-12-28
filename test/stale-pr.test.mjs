// When a run finds nothing to upgrade, it says so if our open PR has nothing left to add.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';

const BOT = { login: 'github-actions[bot]', id: 41898282 };
const LINE = '#12 is no longer needed: its upgrades are already in main. You can close it.';
const pull = (over = {}) => ({
  number: 12, user: BOT, base: { ref: 'main' }, head: { repo: { full_name: 'acme/app' } },
  body: 'text\n<!-- ringosec alpha@1.0.1 alpha@2.0.3 gone@3.0.0 -->', ...over,
});

// `open`: the open pulls GitHub answers with, or a status code. `files`: what the PR changes.
async function plan(t, { alpha = ['1.0.1', '2.1.0'], open = [pull()], pnpm = false, files = [pnpm ? 'pnpm-lock.yaml' : 'package-lock.json'], major } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-stale-'));
  const before = process.exitCode;
  const methods = new Set();
  const logged = [];
  try {
    const [top, nested] = alpha;
    writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
    if (pnpm) writeFileSync(join(dir, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\npackages:\n\n${alpha.map((v) => `  alpha@${v}:\n    resolution: {integrity: sha512-x}\n`).join('\n')}\nsnapshots:\n`);
    else writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      '': { name: 'app' },
      'node_modules/alpha': { version: top },
      'node_modules/b/node_modules/alpha': { version: nested },
    } }));
    writeFileSync(join(dir, 'summary'), '');
    t.mock.method(console, 'log', (line) => logged.push(line));
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
      const { hostname, pathname, searchParams } = new URL(url);
      const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
      if (hostname === 'api.osv.dev') return json({ results: JSON.parse(init.body).queries.map(() => ({})) });
      assert.equal(hostname, 'api.github.com');
      methods.add(init.method ?? 'GET');
      if (pathname.endsWith('/pulls/12/files')) return json(files.map((filename) => ({ filename })));
      if (searchParams.get('state') === 'closed') return json([]);
      return typeof open === 'number' ? json({}, open) : json(open);
    });
    await runFix({
      RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: join(dir, 'plan.json'), GITHUB_WORKSPACE: dir, INPUT_PATH: '.',
      GITHUB_REPOSITORY: 'acme/app', GITHUB_REF_NAME: 'main', GITHUB_TOKEN: 't', GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      ...(major && { RINGOSEC_MAJOR: 'true' }),
    });
    const failed = process.exitCode !== before;
    return { failed, log: logged.join('\n'), summary: readFileSync(join(dir, 'summary'), 'utf8'), methods: [...methods] };
  } finally {
    process.exitCode = before;
    t.mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('all its upgrades are in: one line in the summary, one notice, and only reads', async (t) => {
  const r = await plan(t);
  assert.equal(r.failed, false, r.log);
  assert.match(r.log, /ringosec: no PR: no known advisories/);
  assert.equal(r.summary.split(LINE).length, 2, r.summary);
  assert.ok(r.log.split('\n').includes(`::notice title=ringosec::${LINE}`), r.log);
  assert.deepEqual(r.methods, ['GET']);
});

test('a pnpm project: the same line', async (t) => {
  const r = await plan(t, { pnpm: true });
  assert.equal(r.failed, false, r.log);
  assert.equal(r.summary.split(LINE).length, 2, r.summary);
});

for (const [name, setup] of Object.entries({
  'one upgrade is still missing': { alpha: ['1.0.0', '2.1.0'] },
  'a copy on the other major is still old': { alpha: ['1.0.1', '2.0.2'] },
  'a PR from a fork with the same branch name': { open: [pull({ head: { repo: { full_name: 'fork/app' } } })] },
  'a PR someone else opened': { open: [pull({ user: { login: 'dev', id: 1 } })] },
  'a PR into another branch': { open: [pull({ base: { ref: 'next' } })] },
  'a pnpm project with one upgrade still missing': { pnpm: true, alpha: ['1.0.0', '2.1.0'] },
  'a PR for another lockfile': { files: ['web/package-lock.json'] },
  'a marker that cannot be read': { open: [pull({ body: '<!-- ringosec alpha -->' })] },
  'no marker': { open: [pull({ body: null })] },
  'no open PR': { open: [] },
})) {
  test(`says nothing: ${name}`, async (t) => {
    const r = await plan(t, setup);
    assert.equal(r.failed, false, r.log);
    assert.match(r.summary, /ringosec: no PR: no known advisories/);
    assert.doesNotMatch(r.log + r.summary, /no longer needed|not checked/);
  });
}

// A major PR is for the copies on the old major, which the weekly PR leaves alone.
const MAJOR = { major: true, open: [pull({ body: '<!-- ringosec alpha@2.0.3 -->' })] };

test('says nothing about a major PR while a copy is still on the old major', async (t) => {
  const r = await plan(t, { ...MAJOR, alpha: ['1.0.1', '2.1.0'] });
  assert.equal(r.failed, false, r.log);
  assert.doesNotMatch(r.log + r.summary, /no longer needed|not checked/);
});

test('says that a major PR is no longer needed once its upgrade is in', async (t) => {
  const r = await plan(t, { ...MAJOR, alpha: ['2.0.3', '2.1.0'] });
  assert.equal(r.failed, false, r.log);
  assert.equal(r.summary.split(LINE).length, 2, r.summary);
});

test('a failed lookup does not fail the run, and says the PR was not checked', async (t) => {
  const r = await plan(t, { open: 502 });
  assert.equal(r.failed, false, r.log);
  assert.match(r.log, /^ringosec: the open PR was not checked: .*502$/m);
  assert.doesNotMatch(r.log + r.summary, /no longer needed/);
});
