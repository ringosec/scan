import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../scripts/merge-rate.mjs';

const API = 'https://api.github.com';
const NOW = new Date('2026-03-01T00:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();
const REPOS = ['o/a', 'o/b', 'o/c'];
const BOT = { login: 'github-actions[bot]', id: 41898282 };
const HUMAN = { login: 'someone', id: 7 };

const ourCommit = (over = {}) => ({
  author: BOT,
  committer: { login: 'web-flow' },
  commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: true } },
  parents: [{}],
  ...over,
});
const theirCommit = () => ourCommit({ author: HUMAN, committer: HUMAN });

// The shape of a real "Update branch" commit: the person as author, GitHub as committer, and the pull request's head
// and the base as parents. Seen in our own repos, for example ofri-peretz/serverless 478081d.
const update = (over = {}) => ourCommit({
  author: HUMAN,
  commit: { message: "Merge branch 'main' into ringosec/fix", verification: { verified: true } },
  parents: [{}, {}],
  ...over,
});
const file = (sha, patch, filename = 'package-lock.json') => ({ filename, status: 'modified', sha, patch });
const FIX = file('a1', '@@ -5,3 +5,3 @@ x\n one\n-old\n+new\n two');

let number = 0;
function pr(kind, { age = 10, user = BOT, ref = 'ringosec/fix', headRepo, commits, ourFiles = [FIX], files = ourFiles } = {}) {
  return {
    number: ++number,
    state: kind === 'open' ? 'open' : 'closed',
    merged_at: kind === 'merged' || kind === 'edited' ? daysAgo(1) : null,
    created_at: daysAgo(age),
    user,
    headRepo,
    ref,
    ourFiles,
    files,
    commits: commits ?? (kind === 'edited' ? [ourCommit(), theirCommit()] : [ourCommit()]),
  };
}
const many = (count, kind, opts) => Array.from({ length: count }, () => pr(kind, opts));

// A fake GitHub: { 'owner/name': [pr, …] }, served `size` items a page with Link headers.
function fake(repos, size = 100) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const u = new URL(url);
    const m = /^\/repos\/([^/]+\/[^/]+)\/(?:pulls(?:\/(\d+)\/(commits|files))?|commits\/c(\d+))$/.exec(u.pathname);
    const list = m && repos[m[1]];
    if (!list) return new Response('{"message":"Not Found"}', { status: 404 });
    const one = list.find((p) => p.number === Number(m[2] ?? m[4]));
    const items = m[4] ? one.ourFiles
      : m[3] === 'files' ? one.files
      : m[3] ? one.commits.map((c, i) => ({ sha: i ? 'other' : `c${one.number}`, ...c }))
      : list.map(({ commits, headRepo, ref, ourFiles, files, ...p }) => ({ ...p, head: { ref, repo: { full_name: headRepo ?? m[1] } } }));
    const page = Number(u.searchParams.get('page') ?? 1);
    u.searchParams.set('page', page + 1);
    const headers = page * size < items.length ? { link: `<${u}>; rel="next", <${u}>; rel="last"` } : {};
    const part = items.slice((page - 1) * size, page * size);
    return new Response(JSON.stringify(m[4] ? { files: part } : part), { headers });
  };
  return { fetch, calls };
}

const dir = mkdtempSync(join(tmpdir(), 'merge-rate-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
function reposFile(content) {
  const path = join(dir, `repos${++files}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

const argv = (repos, over = {}) => Object.entries({ repos, weeks: 4, 'min-n': 10, 'min-rate': 0.8, ...over })
  .flatMap(([k, v]) => (v === undefined ? [] : [`--${k}`, String(v)]));

async function check(args, fetch, env = {}) {
  const out = [], err = [];
  const code = await run(args, { fetch, env, now: NOW, log: (l) => out.push(l), error: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const measure = (data, { size, repos = Object.keys(data), ...over } = {}) => check(argv(reposFile(repos), over), fake(data, size).fetch);

// 3 repos, `good` merged unedited and `bad` closed.
const spread = (good, bad) => {
  const all = [...many(good, 'merged'), ...many(bad, 'closed')];
  return Object.fromEntries(REPOS.map((r, i) => [r, all.filter((_, j) => j % 3 === i)]));
};
const total = (out) => out.split('\n').find((l) => l.startsWith('total:'));

test('counts every outcome per repo and in total', async () => {
  const r = await measure({
    'o/a': [pr('merged'), pr('edited'), pr('closed'), pr('open')],
    'o/b': [pr('merged'), pr('open', { age: 2 })],
    'o/c': [pr('merged')],
  });
  assert.match(r.out, /o\/a: opened 4, merged unedited 1, merged after edits 1, closed unmerged 1, still open 1, under 7 days 0, n 4/);
  assert.match(r.out, /o\/b: opened 2, merged unedited 1, merged after edits 0, closed unmerged 0, still open 0, under 7 days 1, n 1/);
  assert.equal(total(r.out), 'total: opened 7, merged unedited 3, merged after edits 1, closed unmerged 1, still open 1, under 7 days 1, n 6');
  assert.match(r.out, /rate: 3\/6 = 50\.0%/);
  assert.equal(r.code, 1);
});

test('rate at the limit passes', async () => {
  const r = await measure(spread(8, 2));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /rate: 8\/10 = 80\.0%/);
  assert.match(r.out, /PASS/);
});

test('rate just under the limit fails and says so', async () => {
  const r = await measure(spread(79, 21));
  assert.equal(r.code, 1);
  assert.match(r.err, /FAIL: rate 0\.79 is under --min-rate 0\.8/);
  assert.doesNotMatch(r.err, /repos|--min-n/);
});

test('too few PRs fails and says so', async () => {
  const r = await measure(spread(9, 0));
  assert.equal(r.code, 1);
  assert.match(r.err, /FAIL: n 9 is under --min-n 10/);
  assert.doesNotMatch(r.err, /min-rate/);
});

test('fewer than 3 repos with PRs fails, even if more are listed', async () => {
  const r = await measure({ 'o/a': many(5, 'merged'), 'o/b': many(5, 'merged'), 'o/c': [] });
  assert.equal(r.code, 1);
  assert.match(r.err, /FAIL: 2 repos have PRs, need 3/);
});

test('a repo with only a young open PR is not one of the 3', async () => {
  const r = await measure({ 'o/a': many(5, 'merged'), 'o/b': many(5, 'merged'), 'o/c': [pr('open', { age: 1 })] });
  assert.equal(r.code, 1);
  assert.match(r.err, /2 repos have PRs/);
});

test('an open PR counts against the rate from 7 days old, not before', async () => {
  const data = spread(8, 2);
  data['o/a'].push(pr('open', { age: 6.9 }));
  assert.equal((await measure(data)).code, 0);
  data['o/a'].push(pr('open', { age: 7 }));
  const r = await measure(data);
  assert.equal(r.code, 1);
  assert.match(r.out, /rate: 8\/11/);
});

test('no PR under 7 days old counts, so a quick merge cannot raise the rate', async () => {
  const data = spread(7, 3);
  data['o/a'].push(...['merged', 'edited', 'closed', 'open'].map((kind) => pr(kind, { age: 6.9 })));
  const r = await measure(data);
  assert.match(r.out, /rate: 7\/10/);
  assert.equal(r.code, 1);
});

test('only PRs opened inside the window count', async () => {
  const data = spread(8, 2);
  data['o/a'].push(pr('closed', { age: 28.1 }), pr('merged', { age: 100 }));
  assert.match((await measure(data)).out, /rate: 8\/10/);
  data['o/a'].push(pr('closed', { age: 28 }));
  assert.match((await measure(data)).out, /rate: 8\/11/);
});

const outcome = async (over, size) => {
  const r = await measure({ 'o/a': [pr('merged', { commits: [ourCommit(), update()], ...over })] }, { size });
  assert.notEqual(r.code, 2, r.err);
  return [/merged unedited 1/.test(total(r.out)) && 'unedited', /merged after edits 1/.test(total(r.out)) && 'edited',
    /updated from base 1/.test(total(r.out)) && 'updated'].filter(Boolean).join();
};

test('only "Update branch" clicks, and the same files at the end: unedited', async () => {
  assert.equal(await outcome({}), 'unedited');
  assert.equal(await outcome({ commits: [ourCommit(), update(), update()] }), 'unedited');
  const two = [FIX, file('b1', '@@ -1 +1 @@\n-1\n+2', 'package.json')];
  assert.equal(await outcome({ ourFiles: two, files: [...two].reverse() }, 1), 'unedited');
});

test('a merge that also changes the fix is edited', async () => {
  for (const files of [
    [file('a2', FIX.patch.replace('+new', '+other'))],
    [FIX, file('b1', '@@ -1 +1 @@\n-1\n+2', 'index.js')],
  ]) assert.equal(await outcome({ files }), 'edited', JSON.stringify(files));
});

test('a merge that GitHub did not make and sign is edited', async () => {
  for (const extra of [
    update({ committer: HUMAN }),
    update({ commit: { message: 'm', verification: { verified: false } } }),
    update({ parents: [{}] }),
    update({ parents: [{}, {}, {}] }),
  ]) assert.equal(await outcome({ commits: [ourCommit(), extra] }), 'edited', JSON.stringify(extra));
  assert.equal(await outcome({ commits: [update(), ourCommit()] }), 'edited');
});

test('what the API cannot show is "updated from base", printed next to the rate and never in it', async () => {
  const moved = FIX.patch.replace('@@ -5,3 +5,3 @@ x\n one', '@@ -9,3 +9,3 @@ y\n three');
  for (const [ourFiles, files] of [
    [[FIX], [file('a2', moved)]], // the base changed another part of the file
    [[file('a1')], [file('a2')]], // too large for GitHub to show the change
    [[FIX, file('b1', '@@ -1 +1 @@\n-1\n+2', 'package.json')], [FIX]], // the base already has a part
    [[], []],
  ]) assert.equal(await outcome({ ourFiles, files }), 'updated', JSON.stringify(files));
  const r = await measure({ 'o/a': [pr('merged'), pr('merged', { commits: [ourCommit(), update()], files: [file('a2', moved)] })] });
  assert.match(r.out, /^rate: 1\/2 = 50\.0%, updated from base 1$/m);
});

test('merged with anything but exactly our one commit is edited', async () => {
  const unsigned = ourCommit({ commit: { message: 'fix(deps): ringosec weekly upgrade', verification: { verified: false } } });
  const cases = [
    [ourCommit(), theirCommit()],
    [ourCommit(), ourCommit()],
    [theirCommit()],
    [unsigned],
    [ourCommit({ parents: [{}, {}] })],
    [ourCommit({ commit: { message: 'other', verification: { verified: true } } })],
    [],
  ];
  for (const commits of cases) {
    const r = await measure({ 'o/a': [pr('merged', { commits })] });
    assert.match(total(r.out), /merged unedited 0, merged after edits 1,/, JSON.stringify(commits));
  }
});

test('PRs our bot did not open on our branch do not count', async () => {
  const r = await measure({
    'o/a': [
      pr('merged', { user: HUMAN }),
      pr('merged', { user: { login: 'github-actions[bot]', id: 7 } }),
      pr('merged', { headRepo: 'forker/a' }),
      pr('merged', { ref: 'other' }),
      pr('merged'),
    ],
  });
  assert.match(total(r.out), /^total: opened 1, merged unedited 1,/);
});

test('follows pagination of PRs and of commits', async () => {
  const data = spread(8, 2);
  data['o/a'].push(pr('merged', { commits: [ourCommit(), theirCommit()] }));
  const r = await measure(data, { size: 1 });
  assert.equal(total(r.out), 'total: opened 11, merged unedited 8, merged after edits 1, closed unmerged 2, still open 0, under 7 days 0, n 11');
});

test('sends the token from GITHUB_TOKEN, and none without it', async () => {
  for (const [env, expected] of [[{ GITHUB_TOKEN: 't0k' }, 'Bearer t0k'], [{}, undefined]]) {
    const gh = fake(spread(8, 2));
    await check(argv(reposFile(REPOS)), gh.fetch, env);
    assert.ok(gh.calls.length > 3);
    for (const c of gh.calls) assert.equal(c.init.headers.authorization, expected);
  }
});

const isError = (r, message) => {
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, message);
  assert.doesNotMatch(r.out + r.err, /rate:|PASS|FAIL/);
};

test('an API error is an error, never a rate', async () => {
  isError(await measure(spread(8, 2), { repos: [...REPOS, 'o/gone'] }), /error: GitHub .*o\/gone.*404 Not Found/);
  const answers = [
    async () => new Response('{"message":"rate limit"}', { status: 403 }),
    async () => new Response('<html>', { status: 200 }),
    async () => new Response('{}', { status: 200 }),
    async () => { throw new Error('offline t0k'); },
    async () => new Response('[]', { headers: { link: '<https://evil.example/x>; rel="next"' } }),
  ];
  for (const fetch of answers) {
    const r = await check(argv(reposFile(REPOS)), fetch, { GITHUB_TOKEN: 't0k' });
    isError(r, /error: GitHub /);
    assert.doesNotMatch(r.err, /t0k/);
  }
});

test('a failure while reading commits is an error too', async () => {
  const gh = fake(spread(10, 0));
  const fetch = async (url, init) => (url.includes('/commits') ? new Response('{}', { status: 500 }) : gh.fetch(url, init));
  isError(await check(argv(reposFile(REPOS)), fetch), /500/);
});

test('bad arguments are errors', async () => {
  const ok = reposFile(REPOS);
  const none = () => assert.fail('no request expected');
  const bad = [
    [argv(undefined), /--repos/],
    [argv(ok, { weeks: undefined }), /--weeks/],
    [argv(ok, { weeks: 0 }), /--weeks/],
    [argv(ok, { weeks: 'x' }), /--weeks/],
    [argv(ok, { 'min-n': 0 }), /--min-n/],
    [argv(ok, { 'min-n': 1.5 }), /--min-n/],
    [argv(ok, { 'min-rate': 80 }), /--min-rate/],
    [argv(ok, { 'min-rate': 0 }), /--min-rate/],
    [[...argv(ok), '--nope'], /nope/],
    [argv(join(dir, 'missing.json')), /missing\.json/],
    [argv(reposFile('nonsense')), /error:/],
    [argv(reposFile({})), /list/],
    [argv(reposFile(['just-a-name'])), /owner\/name/],
    [argv(reposFile(['o/a', 'O/A', 'o/b'])), /twice/],
  ];
  for (const [args, message] of bad) isError(await check(args, none), message);
});

test('an empty list fails with a clear message', async () => {
  const r = await check(argv(reposFile([])), () => assert.fail('no request expected'));
  assert.equal(r.code, 1);
  assert.match(r.err, /FAIL: .*lists no repositories/);
});

test('the command line run of the committed list exits 1: nobody uses this yet', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'data/fix-repos.json'), 'utf8')), []);
  const r = spawnSync(process.execPath, ['scripts/merge-rate.mjs', ...argv('data/fix-repos.json')], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /lists no repositories/);
});

test('major upgrade PRs are counted apart: n, the rate and the 3 repos stay as they were', async () => {
  const major = { ref: 'ringosec/major' };
  const data = spread(8, 2);
  data['o/a'].push(pr('closed', major), pr('merged', { ref: 'ringosec/major-dir-app-0123456789ab' }), pr('open', { ...major, age: 1 }));
  const r = await measure(data);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /rate: 8\/10 = 80\.0%/);
  assert.match(total(r.out), /^total: opened 10, .*under 7 days 0, n 10, major upgrades \(not in n\) 3$/);

  const only = await measure({ 'o/a': many(5, 'merged'), 'o/b': many(5, 'merged'), 'o/c': many(4, 'merged', major) });
  assert.equal(only.code, 1);
  assert.match(only.err, /2 repos have PRs, need 3/);
});
