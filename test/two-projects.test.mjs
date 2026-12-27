// Two npm projects in one repo: each folder has its own branch and PR, and the repo root keeps ringosec/fix.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { weeklyPrs } from '../src/fix/report.mjs';
import { runFix } from '../src/fix/action.mjs';
import { prBody } from '../src/fix/body.mjs';
import { branchFor, openFixPr } from '../src/fix/open.mjs';

const BASE = 'b'.repeat(40);
const NOW = new Date('2026-12-21T06:17:00Z');
const OLD = '2026-12-01T00:00:00Z';
const BOT = { login: 'github-actions[bot]', id: 41898282 };
const OURS = {
  author: BOT, committer: { login: 'web-flow' }, parents: [{}],
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } },
};
const blob = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');

// A fake GitHub that keeps many branches and PRs. `branches` maps a name to { sha, files: { path: text } }.
function github() {
  const state = { branches: {}, prs: [], writes: 0 };
  const commits = {};
  let n = 0;
  const changed = (files) => Object.entries(files).map(([filename, text]) => ({ filename, status: 'modified', sha: blob(text) }));
  const fetch = async (url, { method = 'GET', body } = {}) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/repos/o/r', '') || '/';
    const data = body ? JSON.parse(body) : undefined;
    const reply = (value, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status });
    if (method !== 'GET') state.writes += 1;
    if (path === '/') return reply({ node_id: 'R_1' });
    if (path === '/pulls' && method === 'GET') {
      const head = searchParams.get('head')?.replace('o:', '');
      return reply(state.prs.filter((p) => p.state === searchParams.get('state') && (!head || p.head.ref === head)));
    }
    let found = /^\/git\/ref\/heads\/(.+)$/.exec(path);
    if (found) return state.branches[found[1]] ? reply({ object: { sha: state.branches[found[1]].sha } }) : reply({ message: 'Not Found' }, 404);
    found = /^\/compare\/b+\.\.\.(.+)$/.exec(path);
    if (found) return reply({ total_commits: 1, commits: [OURS], files: changed(commits[found[1]]) });
    found = /^\/pulls\/(\d+)\/files$/.exec(path);
    if (found) return reply(changed(state.branches[state.prs.find((p) => p.number === Number(found[1])).head.ref].files));
    if (path === '/git/refs') {
      state.branches[data.ref.replace('refs/heads/', '')] = { sha: data.sha, files: {} };
      return reply({}, 201);
    }
    if (method === 'DELETE') return reply(null, 204);
    if (path === '/graphql' && data.query.includes('createCommitOnBranch')) {
      const oid = String(++n).padStart(40, '0');
      commits[oid] = Object.fromEntries(data.variables.input.fileChanges.additions
        .map((a) => [a.path, Buffer.from(a.contents, 'base64').toString()]));
      state.branches[data.variables.input.branch.branchName] = { sha: oid, files: commits[oid] };
      return reply({ data: { createCommitOnBranch: { commit: { oid } } } });
    }
    if (path === '/graphql') {
      for (const u of data.variables.input.refUpdates) {
        const name = u.name.replace('refs/heads/', '');
        if (/^0+$/.test(u.afterOid)) delete state.branches[name];
        else state.branches[name] = { sha: u.afterOid, files: commits[u.afterOid] };
      }
      return reply({ data: { updateRefs: {} } });
    }
    if (path === '/pulls') {
      const number = state.prs.length + 1;
      state.prs.push({
        number, state: 'open', merged_at: null, created_at: OLD, html_url: `https://github.com/o/r/pull/${number}`,
        user: BOT, body: data.body, base: { ref: data.base },
        head: { ref: data.head, sha: state.branches[data.head].sha, repo: { full_name: 'o/r' } },
      });
      return reply(state.prs.at(-1), 201);
    }
    found = /^\/pulls\/(\d+)$/.exec(path);
    if (found) return reply(state.prs[found[1] - 1]);
    return reply({ message: `unexpected ${method} ${path}` }, 500);
  };
  return { state, fetch };
}

const run = (server, files) => {
  const planText = JSON.stringify({ group: files, leaveOneOut: [] });
  return openFixPr({
    planText, planSha256: createHash('sha256').update(planText).digest('hex'), index: 0, repo: 'o/r', base: 'main',
    baseSha: BASE, title: 'T', body: 'B', token: 'x', api: 'http://127.0.0.1:1', fetch: server.fetch, now: NOW,
  });
};
const project = (folder, text = 'v1') => ({
  [`${folder}package.json`]: `${folder}manifest ${text}\n`, [`${folder}package-lock.json`]: `${folder}lock ${text}\n`,
});
// What a run of the old version left: a PR for `files` on ringosec/fix.
async function legacy(files) {
  const server = github();
  await run(server, project(''));
  server.state.branches['ringosec/fix'].files = files;
  const compared = await server.fetch('http://x/repos/o/r/git/refs', { method: 'POST', body: JSON.stringify({ ref: 'refs/heads/tmp', sha: BASE }) });
  assert.equal(compared.status, 201);
  const commit = await server.fetch('http://x/repos/o/r/graphql', {
    method: 'POST',
    body: JSON.stringify({ query: 'createCommitOnBranch', variables: { input: {
      branch: { branchName: 'tmp' },
      fileChanges: { additions: Object.entries(files).map(([path, text]) => ({ path, contents: Buffer.from(text).toString('base64') })) },
    } } }),
  });
  const { data } = await commit.json();
  server.state.branches['ringosec/fix'] = { sha: data.createCommitOnBranch.commit.oid, files };
  delete server.state.branches.tmp;
  server.state.writes = 0;
  return server;
}

test('the root keeps ringosec/fix, and a folder gets its own safe, stable name', () => {
  for (const root of ['', '.', './']) assert.equal(branchFor(root), 'ringosec/fix');
  assert.equal(branchFor('./web'), branchFor('web'));
  assert.equal(branchFor('web/'), branchFor('web'));
  const folders = ['web', 'Web', 'a/b', 'a-b', 'a b', 'staging', 'x.lock', '$(rm -rf ~)', "';id;'", 'é', 'ü', 'long/'.repeat(60)];
  const names = folders.map(branchFor);
  assert.equal(new Set(names).size, folders.length);
  for (const name of names) {
    assert.match(name, /^ringosec\/fix-dir-[a-z0-9-]+$/);
    execFileSync('git', ['check-ref-format', `refs/heads/${name}`]);
  }
});

test('api and web end with two open PRs, each with only its own files, and later runs leave the other alone', async () => {
  const server = github();
  const { state } = server;
  assert.equal((await run(server, project('api/'))).result, 'opened');
  assert.equal((await run(server, project('web/'))).result, 'opened');
  const branches = [branchFor('api'), branchFor('web')];
  assert.deepEqual(state.prs.map((p) => p.head.ref), branches);
  assert.deepEqual(Object.keys(state.branches).sort(), [...branches].sort());
  assert.deepEqual(state.branches[branches[0]].files, project('api/'));
  assert.deepEqual(state.branches[branches[1]].files, project('web/'));

  const web = state.branches[branches[1]].sha;
  assert.equal((await run(server, project('api/', 'v2'))).result, 'updated');
  assert.equal(state.branches[branches[1]].sha, web);
  const api = state.branches[branches[0]].sha;
  assert.equal((await run(server, project('web/', 'v2'))).result, 'updated');
  assert.equal(state.branches[branches[0]].sha, api);

  assert.equal((await run(server, project(''))).result, 'opened');
  assert.equal(state.prs.at(-1).head.ref, 'ringosec/fix');
  assert.equal(state.prs.length, 3);
});

test('an open web PR still on ringosec/fix: no second PR for web, and the root does not take it over', async () => {
  const server = await legacy(project('web/'));
  const web = await run(server, project('web/', 'v2'));
  assert.equal(web.result, 'unchanged', web.reason);
  assert.equal(web.number, 1);
  const root = await run(server, project('', 'v2'));
  assert.equal(root.result, 'refused', root.reason);
  assert.equal(server.state.writes, 0);
  assert.equal((await run(server, project('api/'))).result, 'opened');
});

test('a PR on ringosec/fix that does not show its folder: nothing is written', async () => {
  const server = await legacy({ 'notes.txt': 'x' });
  for (const folder of ['', 'web/']) assert.equal((await run(server, project(folder, 'v2'))).result, 'refused', folder);
  assert.equal(server.state.writes, 0);
});

test('the fetch line names the folder branch', () => {
  const none = { upgrades: [], listed: [], warnings: [] };
  assert.match(prBody(none).body, /git fetch origin ringosec\/fix && /);
  assert.ok(prBody(none, { branch: branchFor('web') }).body.includes(`git fetch origin ${branchFor('web')} && `));
});

test('the rate counts every branch of ours and no look-alike', async () => {
  const ours = ['ringosec/fix', branchFor('web'), branchFor('a/b')];
  const others = ['ringosec/fix-me', 'ringosec/fix-dir-web', `${branchFor('web')}-staging-1766300000000`, 'ringosec/fixed', `x/${ours[1]}`,
    'ringosec/fix-staging-1766300000000'];
  const pulls = [...ours, ...others].map((ref, number) => ({
    number, created_at: OLD, user: BOT, head: { ref, repo: { full_name: 'o/r' } },
  }));
  const prs = await weeklyPrs('o/r', { since: 0, fetch: async () => new Response(JSON.stringify(pulls)) });
  assert.deepEqual(prs.map((p) => p.head.ref), ours);
});

test('a folder run reads closed and finished PRs of its own branch and of ringosec/fix', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-two-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web/package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  const pull = (number, ref) => ({
    number, user: BOT, merged_at: null, body: '<!-- ringosec left-pad@1.0.1 -->', base: { ref: 'main' },
    head: { ref, repo: { full_name: 'o/r' } },
  });
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/files')) return new Response(JSON.stringify([{ filename: 'web/package-lock.json' }]));
    const head = searchParams.get('head');
    asked.push(`${searchParams.get('state')} ${head}`);
    const legacyOpen = searchParams.get('state') === 'open' && head === 'o:ringosec/fix';
    return new Response(JSON.stringify(legacyOpen ? [pull(4, 'ringosec/fix')] : []));
  });
  const printed = [];
  t.mock.method(console, 'log', (line) => printed.push(line));
  const summary = join(dir, 'summary');
  await runFix({
    RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: join(dir, 'plan.json'), INPUT_PATH: 'web/', GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'x', GITHUB_REF_NAME: 'main', GITHUB_STEP_SUMMARY: summary,
  });
  const web = `o:${branchFor('web')}`;
  assert.deepEqual(asked.sort(), [`closed ${web}`, 'closed o:ringosec/fix', `open ${web}`, 'open o:ringosec/fix'].sort());
  assert.match(readFileSync(summary, 'utf8'), /#4 is no longer needed/);
});

test('fix.yml keeps two folders apart', () => {
  const workflow = readFileSync(new URL('../.github/workflows/fix.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^ {2}group: ringosec-fix-\$\{\{ inputs\.path \}\}\$\{\{ inputs\.major && '-major' \|\| '' \}\}$/m);
  assert.doesNotMatch(workflow, /name: ringosec-plan$/m);
  assert.equal(workflow.match(/name: \$\{\{ (steps\.plan|needs\.plan)\.outputs\.artifact \|\| 'ringosec-plan' \}\}/g).length, 3);
});
