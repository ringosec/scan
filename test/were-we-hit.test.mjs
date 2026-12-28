// `ringosec were-we-hit`: a malicious version that was in a lockfile once is found in the git history. One local server stands in for OSV.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

let server, down = false;
const asked = [], made = [];
const VULNS = {
  'MAL-0000-1': { id: 'MAL-0000-1', summary: 'planted\u001b[31m' },
  'GHSA-aaaa-aaaa-aaaa': { id: 'GHSA-aaaa-aaaa-aaaa', summary: 'an ordinary bug', database_specific: { severity: 'HIGH' } },
};

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      asked.push(req.url);
      if (req.url === '/v1/querybatch') {
        const ids = { 'evil@6.6.6': ['MAL-0000-1'], 'buggy@1.0.0': ['GHSA-aaaa-aaaa-aaaa'] };
        return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: (ids[`${q.package.name}@${q.version}`] ?? []).map((id) => ({ id })) })) }));
      }
      if (down) return res.writeHead(404).end();
      res.end(JSON.stringify(VULNS[req.url.split('/').at(-1)]));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
});
after(() => {
  server.closeAllConnections(); server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const npm = (list) => ({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(list.map(([n, version]) => [`node_modules/${n}`, { version }])) } }) });
const pnpm = (list) => ({ 'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n${list.map(([n, v]) => `      ${n}:\n        specifier: ${v}\n        version: ${v}\n`).join('')}\npackages:\n\n${list.map(([n, v]) => `  ${n}@${v}:\n    resolution: {integrity: sha512-x}\n\n`).join('')}snapshots:\n\n${list.map(([n, v]) => `  ${n}@${v}: {}\n\n`).join('')}` });
const yarn = (list) => ({
  'package.json': JSON.stringify({ name: 'x', dependencies: Object.fromEntries(list) }),
  'yarn.lock': `# yarn lockfile v1\n${list.map(([n, v]) => `\n\n${n}@${v}:\n  version "${v}"\n  resolved "https://registry.yarnpkg.com/${n}/-/${n}-${v}.tgz#a"\n`).join('')}`,
});
const OK = [['fine', '1.0.0']], BAD = [['fine', '1.0.0'], ['evil', '6.6.6']];

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-hit-'));
  made.push(dir);
  let day = 0;
  const git = (...args) => {
    const date = `2024-01-${String(day).padStart(2, '0')}T12:00:00Z`;
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
  };
  git('init', '-q', '-b', 'main');
  /** One commit per call, one day later than the last. Returns its short id. */
  const commit = (files, act) => {
    day++;
    if (act) act(git);
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); }
    git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'c');
    return git('rev-parse', '--short=10', 'HEAD');
  };
  return { dir, git, commit };
}
const run = (...args) => new Promise((done) => {
  asked.length = 0;
  execFile('node', [resolve('src/cli.mjs'), 'were-we-hit', ...args], { env: { ...process.env, RINGOSEC_OSV_URL: `http://127.0.0.1:${server.address().port}` }, timeout: 60_000 },
    (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr }));
});

for (const [name, lock] of Object.entries({ npm, pnpm, yarn })) {
  test(`${name}: a malicious version that came and went is found, with both commits`, async () => {
    const r = repo();
    r.commit(lock(OK));
    const came = r.commit(lock(BAD));
    r.commit({ 'readme.md': 'x' });
    const went = r.commit(lock(OK));
    const { status, stdout } = await run(r.dir);
    assert.equal(status, 1, stdout);
    assert.match(stdout, /evil@6\.6\.6 {2}MAL-0000-1/);
    assert.match(stdout, new RegExp(`came in +${came} +2024-01-02`));
    assert.match(stdout, new RegExp(`went out +${went} +2024-01-04`));
    assert.doesNotMatch(stdout, /still there|\u001b/);
  });
}

test('a version that is still there is said to be, with the branch', async () => {
  const r = repo();
  r.commit(npm(OK));
  r.commit({}, (git) => git('switch', '-q', '-c', 'old-work'));
  const came = r.commit(npm(BAD));
  r.git('switch', '-q', 'main');
  const { status, stdout } = await run(r.dir);
  assert.equal(status, 1);
  assert.match(stdout, new RegExp(`came in +${came}`));
  assert.match(stdout, /still there on old-work\n/);
  assert.doesNotMatch(stdout, /went out/);
});

test('a merge that brings the version to main is not a second arrival, and a lockfile in a folder is read', async () => {
  const r = repo(), at = (files) => Object.fromEntries(Object.entries(files).map(([k, v]) => [`apps/web/${k}`, v]));
  r.commit(at(npm(OK)));
  const came = r.commit(at(npm(BAD)), (git) => git('switch', '-q', '-c', 'work'));
  r.commit({ 'readme.md': 'x' }, (git) => git('switch', '-q', 'main'));
  r.commit({}, (git) => git('merge', '-q', '--no-ff', 'work', '-m', 'm'));
  const went = r.commit(at(npm(OK)));
  r.git('branch', '-D', 'work');
  const { stdout } = await run(r.dir);
  assert.match(stdout, /apps\/web\/package-lock\.json/);
  assert.match(stdout, new RegExp(`came in +${came}`));
  assert.match(stdout, new RegExp(`went out +${went}`));
  assert.doesNotMatch(stdout, /times/);
});

test('a version that came back is said to have come in twice', async () => {
  const r = repo();
  const first = r.commit(npm(BAD));
  r.commit(npm(OK)); r.commit(npm(BAD));
  const last = r.commit(npm(OK));
  const { stdout } = await run(r.dir);
  assert.match(stdout, new RegExp(`came in +${first} .*2 times`));
  assert.match(stdout, new RegExp(`went out +${last}`));
});

test('a clean repo reports no malware, and an ordinary advisory is not one', async () => {
  const r = repo();
  r.commit(npm(OK));
  r.commit(npm([['buggy', '1.0.0']]));
  const { status, stdout } = await run(r.dir);
  assert.equal(status, 0, stdout);
  assert.match(stdout, /^No known malware in 2 package versions/);
  assert.match(stdout, /leaves no trace/);
  assert.doesNotMatch(stdout, /buggy|came in/);
});

test('a shallow clone is not called clean', async () => {
  const r = repo();
  r.commit(npm(BAD)); r.commit(npm(OK));
  const dir = join(r.dir, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${r.dir}`, dir], { stdio: 'pipe' });
  const { status, stdout, stderr } = await run(dir);
  assert.equal(status, 2);
  assert.doesNotMatch(stdout, /^No known malware/m);
  assert.match(stderr, /shallow clone.*git fetch --unshallow/s);
});

test('in a shallow clone the oldest commit is not named as the arrival', async () => {
  const r = repo();
  r.commit(npm(BAD)); const oldest = r.commit({ 'readme.md': 'x' });
  const dir = join(r.dir, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${r.dir}`, dir], { stdio: 'pipe' });
  const { status, stdout } = await run(dir);
  assert.equal(status, 2);
  assert.match(stdout, new RegExp(`came in +at or before ${oldest}`));
});

test('a lockfile that could not be read is named, and the result is not called clean', async () => {
  const r = repo();
  const old = r.commit({ 'package-lock.json': '{"lockfileVersion":1,"dependencies":{}}' });
  const next = r.commit(npm(BAD));
  r.commit(npm(OK));
  const { status, stdout, stderr } = await run(r.dir);
  assert.equal(status, 2);
  assert.match(stderr, new RegExp(`package-lock\\.json.*${old}.*lockfileVersion 1`));
  assert.match(stdout, new RegExp(`came in +at or before ${next}`));
});

test('advisory details that cannot be read make the result incomplete', async () => {
  const r = repo();
  r.commit(npm([['buggy', '1.0.0']]));
  down = true;
  try {
    const { status, stdout, stderr } = await run(r.dir);
    assert.equal(status, 2);
    assert.doesNotMatch(stdout, /^No known malware/m);
    assert.match(stderr, /GHSA-aaaa-aaaa-aaaa|1 advisory/);
  } finally { down = false; }
});

test('--package searches for one version and asks nobody', async () => {
  const r = repo();
  r.commit(npm(OK)); const went = r.commit(npm([]));
  const hit = await run(r.dir, '--package', 'fine@1.0.0');
  assert.equal(hit.status, 1);
  assert.match(hit.stdout, new RegExp(`fine@1\\.0\\.0[^]*went out +${went}`));
  assert.deepEqual(asked, []);
  const miss = await run(r.dir, '--package', '@scope/fine@1.0.0');
  assert.equal(miss.status, 0);
  assert.match(miss.stdout, /^@scope\/fine@1\.0\.0 was in none of/);
  assert.equal((await run(r.dir, '--package', 'fine')).status, 2);
});

test('--package can be repeated: every version gets its own answer, in any order', async () => {
  const r = repo();
  r.commit(npm(BAD)); const went = r.commit(npm(OK));
  for (const list of [['evil@6.6.6', 'gone@1.0.0'], ['gone@1.0.0', 'evil@6.6.6']]) {
    const { status, stdout } = await run(r.dir, ...list.flatMap((p) => ['--package', p]));
    assert.equal(status, 1, stdout);
    assert.match(stdout, new RegExp(`^evil@6\\.6\\.6\\n[^]*went out +${went}`, 'm'));
    assert.match(stdout, /^gone@1\.0\.0 was in none of/m);
    assert.doesNotMatch(stdout, /^evil@6\.6\.6 was in none of/m);
  }
  assert.deepEqual(asked, []);
  const none = await run(r.dir, '--package', 'gone@1.0.0', '--package', 'gone@2.0.0-rc.1');
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^gone@1\.0\.0 was in none of.*\ngone@2\.0\.0-rc\.1 was in none of/m);
});

test('--package takes one exact version, and says so', async () => {
  const r = repo();
  r.commit(npm(BAD));
  for (const bad of ['evil@6.6.6,fine@1.0.0', 'evil@6.6.6,6.6.7', 'evil@6', 'evil@6.x', 'evil@^6.6.6', 'evil@6.6.6 fine@1.0.0']) {
    const { status, stdout, stderr } = await run(r.dir, '--package', 'fine@1.0.0', '--package', bad);
    assert.equal(status, 2, bad);
    assert.equal(stdout, '');
    assert.match(stderr, /one exact version.*repeat --package for more/);
  }
});

test('an old npm-shrinkwrap.json is searched like a package-lock.json', async () => {
  const r = repo(), old = { 'npm-shrinkwrap.json': npm(BAD)['package-lock.json'] };
  const came = r.commit(old);
  const went = r.commit(npm(OK), (git) => git('rm', '-q', 'npm-shrinkwrap.json'));
  const { status, stdout } = await run(r.dir, '--package', 'evil@6.6.6');
  assert.equal(status, 1, stdout);
  assert.match(stdout, new RegExp(`npm-shrinkwrap\\.json\\n +came in +${came}.*\\n +went out +${went}`));
});

test('an old Bun lockfile is named once, and the result is not called clean', async () => {
  for (const file of ['bun.lock', 'bun.lockb']) {
    const r = repo();
    r.commit({ [`node_modules/x/${file}`]: 'theirs', [`web/${file}`]: 'one' });
    r.commit({ [`web/${file}`]: 'two' });
    r.commit(npm(OK), (git) => git('rm', '-q', `web/${file}`));
    const { status, stdout, stderr } = await run(r.dir, '--package', 'evil@6.6.6');
    assert.equal(status, 2, stdout);
    assert.match(stderr, new RegExp(`^Not read: 2 versions of web/${file}, first in [0-9a-f]{10} .*Bun`));
    assert.equal(stderr.trim().split('\n').length, 1, stderr);
  }
});

test('a Bun lockfile of a dependency does not count', async () => {
  const r = repo();
  r.commit({ ...npm(OK), 'node_modules/x/bun.lock': 'theirs', 'node_modules/x/npm-shrinkwrap.json': 'theirs' });
  const { status, stderr } = await run(r.dir, '--package', 'evil@6.6.6');
  assert.equal(status, 0, stderr);
});

const clone = (r) => {
  const dir = join(r.dir, 'clone');
  execFileSync('git', ['clone', '-q', `file://${r.dir}`, dir], { stdio: 'pipe' });
  return dir;
};

test('a version that is only on a remote branch of a clone is found, with the name git gives that branch', async () => {
  const r = repo();
  r.commit(npm(OK));
  const came = r.commit(npm(BAD), (git) => git('switch', '-q', '-c', 'team/side'));
  r.git('switch', '-q', 'main');
  const { status, stdout } = await run(clone(r), '--package', 'evil@6.6.6');
  assert.equal(status, 1, stdout);
  assert.match(stdout, new RegExp(`came in +${came}`));
  assert.match(stdout, /still there on origin\/team\/side\n/);
  assert.match(stdout, /not fetched to this machine were not searched.*`git fetch --all`/);
});

test('a local branch and its remote copy are named once, unless they differ', async () => {
  const r = repo();
  r.commit(npm(BAD));
  const dir = clone(r);
  assert.match((await run(dir, '--package', 'evil@6.6.6')).stdout, /still there on main\n/);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'c'], { cwd: dir, stdio: 'pipe' });
  assert.match((await run(dir, '--package', 'evil@6.6.6')).stdout, /still there on main, origin\/main\n/);
});

test('no lockfile in the history is not a clean result', async () => {
  const r = repo();
  r.commit({ 'readme.md': 'x' });
  const { status, stdout, stderr } = await run(r.dir);
  assert.equal(status, 2);
  assert.equal(stdout, '');
  assert.match(stderr, /no package-lock\.json, npm-shrinkwrap\.json, pnpm-lock\.yaml or yarn\.lock/);
});
