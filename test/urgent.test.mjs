// The daily urgent run: only malware and critical advisories, and an open PR of ours never loses an upgrade.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { runFix } from '../src/fix/action.mjs';
import { prBody } from '../src/fix/body.mjs';
import { openFixPr } from '../src/fix/open.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const BASE = 'b'.repeat(40), HEAD = 'a'.repeat(40), NEW = 'c'.repeat(40);
const NOW = new Date('2026-12-24T05:43:00Z');
const dir = mkdtempSync(join(tmpdir(), 'ringosec-urgent-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const NAMES = ['crit', 'evil', 'high', 'old'];
writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'app', lockfileVersion: 3, packages: {
  '': { name: 'app', dependencies: Object.fromEntries(NAMES.map((n) => [n, '^1.0.0'])) },
  ...Object.fromEntries(NAMES.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])),
} }));

const advisory = (name, severity, over = {}) => ({ package: name, version: '1.0.0', id: `GHSA-${name}`, severity, fixed: '1.0.1', relation: 'direct', summary: name, ...over });
const CRIT = advisory('crit', 'CRITICAL'), HIGH = advisory('high', 'HIGH'), OLD = advisory('old', 'LOW');
const EVIL = advisory('evil', 'UNKNOWN', { id: 'MAL-2026-1' });
const resolveSets = async ({ upgrades }) => ({
  upgraded: upgrades.map((u) => ({ ...u, remaining: [] })),
  group: upgrades.length ? { 'package-lock.json': upgrades.map((u) => u.name).join() } : {},
  leaveOneOut: [], dropped: [],
});
const plan = (advisories, over = {}) => planFix({ repo: dir, urgent: true, lookup: async () => structuredClone(advisories), resolveSets, ...over });
const bodyOf = (names) => `text\n<!-- ringosec ${names.map((n) => `${n}@1.0.1`).join(' ')} -->`;

// GitHub with one open PR of ours, or none. `seen.saved` is the PR as opened or updated.
function github(prBodyText, over = {}) {
  const seen = { writes: 0, saved: null };
  const answer = (key, data) => {
    if (key === 'GET /') return { node_id: 'R_1' };
    if (key === 'GET /pulls') {
      return prBodyText === undefined ? [] : [{ number: 7, html_url: 'u', created_at: '2026-12-22T05:43:00Z', body: prBodyText,
        base: { ref: 'main' }, head: { repo: { full_name: 'o/r' } }, ...over }];
    }
    if (key.startsWith('GET /git/ref/')) return prBodyText === undefined ? null : { object: { sha: HEAD } };
    if (key.startsWith('GET /compare/')) {
      return { total_commits: 1, files: [], commits: [{ sha: HEAD, author: { login: 'github-actions[bot]', id: 41898282 }, committer: { login: 'web-flow' },
        commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } }, parents: [{}] }] };
    }
    seen.writes++;
    if (key.endsWith('/graphql')) return { data: { createCommitOnBranch: { commit: { oid: NEW } }, updateRefs: {} } };
    if (/ \/pulls/.test(key)) seen.saved = { key, ...data };
    return { number: 7, html_url: 'u' };
  };
  const fetch = async (url, { method = 'GET', body } = {}) => {
    const value = answer(`${method} ${new URL(url).pathname.replace(/^\/repos\/o\/r/, '') || '/'}`, body && JSON.parse(body));
    return new Response(JSON.stringify(value ?? { message: 'Not Found' }), { status: value ? 200 : 404 });
  };
  return { seen, fetch };
}
const open = (server, out) => openFixPr({ planText: out.text, planSha256: out.sha256, index: 0, repo: 'o/r', base: 'main', baseSha: BASE,
  ...prBody(selectionFor(out.plan, 0)), token: 't', fetch: server.fetch, now: NOW, urgent: true });
const names = (out) => out.plan.upgrades.map((u) => u.name).sort();

test('a critical advisory opens a PR, with malware and without the high one', async () => {
  const out = await plan([HIGH, CRIT, EVIL]);
  assert.deepEqual(names(out), ['crit', 'evil']);
  assert.deepEqual(out.plan.listed.map((p) => [p.name, p.reason]), [['high', 'not-urgent']]);
  const server = github();
  assert.equal((await open(server, out)).result, 'opened');
  assert.match(server.seen.saved.body, /not malware or critical/);
});

test('only a high advisory: nothing urgent', async () => {
  assert.match((await plan([HIGH])).nothing, /nothing urgent/);
});

test('a PR 2 days old gets the critical upgrade and keeps its own', async () => {
  const body = bodyOf(['high', 'old']);
  const out = await plan([HIGH, CRIT, OLD], { openBody: body, cap: 1 });
  assert.deepEqual(names(out), ['crit', 'high', 'old']);
  const server = github(body);
  assert.equal((await open(server, out)).result, 'updated');
  for (const name of ['crit', 'high', 'old']) assert.match(server.seen.saved.body, new RegExp(`<!-- ringosec .*${name}@1\\.0\\.1.* -->`));
});

test('the critical upgrade is already in the open PR, at that version or later: nothing urgent', async () => {
  assert.match((await plan([HIGH, CRIT], { openBody: bodyOf(['crit']) })).nothing, /nothing urgent/);
  assert.match((await plan([CRIT], { openBody: '<!-- ringosec crit@1.0.10 -->' })).nothing, /nothing urgent/);
  assert.deepEqual(names(await plan([CRIT], { openBody: '<!-- ringosec crit@1.0.0 -->' })), ['crit']);
});

test('the critical upgrade does not resolve: the open PR is not remade for nothing', async () => {
  const out = await plan([HIGH, CRIT], { openBody: bodyOf(['high']), resolveSets: async ({ upgrades }) => ({
    ...await resolveSets({ upgrades: upgrades.filter((u) => u.name !== 'crit') }), dropped: [{ name: 'crit', reason: 'too new' }],
  }) });
  assert.match(out.nothing, /nothing urgent/);
  assert.ok(out.listed.some((p) => p.name === 'crit' && p.reason === 'too new'));
});

test('an update that would lose an upgrade, or cannot tell, writes nothing', async () => {
  const out = await plan([CRIT]);
  for (const body of [bodyOf(['high']), 'the marker was edited away']) {
    const server = github(body);
    assert.equal((await open(server, out)).result, 'unchanged');
    assert.equal(server.seen.writes, 0);
  }
});

// The Action itself, with GitHub and OSV answered here. `osv` maps a package to its severity.
async function action(env, server, osv = {}) {
  const summary = join(dir, 'summary');
  writeFileSync(summary, '');
  const real = globalThis.fetch, { log } = console;
  globalThis.fetch = async (url, init = {}) => {
    const { host, pathname } = new URL(url);
    if (host === 'api.github.com') return server.fetch(url, init);
    if (pathname === '/v1/querybatch') {
      return Response.json({ results: JSON.parse(init.body).queries.map((q) => (osv[q.package.name] ? { vulns: [{ id: `GHSA-${q.package.name}` }] } : {})) });
    }
    const name = pathname.split('GHSA-')[1];
    return Response.json({ id: `GHSA-${name}`, summary: name, database_specific: { severity: osv[name] }, affected: [{ package: { ecosystem: 'npm', name },
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }] });
  };
  console.log = () => {};
  try {
    await runFix({ GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'tok', GITHUB_WORKSPACE: dir, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: join(dir, 'out'),
      GITHUB_SHA: BASE, GITHUB_REF_NAME: 'main', RINGOSEC_PLAN_FILE: join(dir, 'plan.json'), RINGOSEC_URGENT: 'true', ...env });
  } finally {
    globalThis.fetch = real;
    console.log = log;
  }
  const failed = process.exitCode;
  process.exitCode = undefined;
  assert.equal(failed, undefined);
  return readFileSync(summary, 'utf8');
}

test('the plan step reads the open PR', async () => {
  const merged = { merged_at: '2026-12-23T00:00:00Z' };
  assert.match(await action({ RINGOSEC_MODE: 'plan' }, github(bodyOf(['crit']), merged), { crit: 'CRITICAL', high: 'HIGH' }), /nothing urgent/);
});

test('the open step updates a PR under 6 days old only when urgent', async () => {
  const body = bodyOf(['high']);
  const out = await plan([HIGH, CRIT], { openBody: body });
  writeFileSync(join(dir, 'plan.json'), out.text);
  const env = { RINGOSEC_MODE: 'open', RINGOSEC_INDEX: '0', RINGOSEC_DRY_RUN: 'false', RINGOSEC_PLAN_SHA256: createHash('sha256').update(out.text).digest('hex') };
  const young = { created_at: new Date(Date.now() - 2 * 86_400_000).toISOString() };
  assert.match(await action(env, github(body, young)), /updated/);
  assert.match(await action({ ...env, RINGOSEC_URGENT: 'false' }, github(body, young)), /unchanged/);
});

test('fix.yml passes `urgent` to the plan and open steps, off by default', () => {
  const yml = readFileSync(new URL('../.github/workflows/fix.yml', import.meta.url), 'utf8');
  assert.match(yml, /^ {6}urgent:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: false$/m);
  assert.equal(yml.match(/RINGOSEC_URGENT: \$\{\{ inputs\.urgent \}\}/g)?.length, 2);
});
