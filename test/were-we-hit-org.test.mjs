// `ringosec were-we-hit --org`: every repo of an organization, cloned one at a time. A fake gh lists them, and git reads
// https://github.com/ from a local folder. Nothing here needs the network.
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const lock = (...names) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) } });
const EVIL = ['--package', 'evil@1.0.0'];

/** `repos`: name -> list of commits, each { branch?, files }, or null for a repo that is listed but cannot be cloned. */
function org(repos, { extra = [], gh } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ringosec-org-test-'));
  made.push(root);
  const bin = join(root, 'bin'), tmp = join(root, 'tmp');
  mkdirSync(bin); mkdirSync(tmp);
  for (const [name, commits] of Object.entries(repos)) {
    if (!commits) continue;
    const dir = join(root, 'hub', 'acme', `${name}.git`);
    mkdirSync(dir, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    for (const { branch, files } of commits) {
      if (branch) git('checkout', '-q', '-B', branch);
      for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
      git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'c');
    }
    if (commits.length) git('checkout', '-q', 'main');
  }
  const rows = [...Object.keys(repos).map((name) => ({ name, fork: false })), ...extra];
  writeFileSync(join(root, 'rows'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> '${root}/calls'\n${gh ?? `cat '${root}/rows'`}\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(root, 'gitconfig'), `[url "file://${root}/hub/"]\n\tinsteadOf = https://github.com/\n[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n`);
  const run = (...args) => new Promise((done) => {
    execFile('node', [resolve('src/cli.mjs'), 'were-we-hit', ...args], {
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, TMPDIR: tmp, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', RINGOSEC_OSV_URL: 'http://127.0.0.1:1' }, timeout: 60_000,
    }, (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr, left: readdirSync(tmp), calls: existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8') : '' }));
  });
  return { run, root };
}
const clean = [{ files: { 'package-lock.json': lock('fine') } }];
const cameAndWent = [...clean, { files: { 'package-lock.json': lock('fine', 'evil') } }, { files: { 'package-lock.json': lock('fine') } }];

test('a version that came and went in one of three repos is found, with the name of the repo', async () => {
  const { status, stdout, stderr, left } = await org({ one: clean, two: cameAndWent, three: clean }).run('--org', 'acme', ...EVIL);
  assert.equal(status, 1, stderr);
  assert.match(stdout, /^two: evil@1\.0\.0/m);
  assert.match(stdout, /^two: +came in +[0-9a-f]{10}/m);
  assert.match(stdout, /^two: +went out +[0-9a-f]{10}/m);
  assert.doesNotMatch(stdout, /^(one|three): evil/m);
  assert.match(stdout, /Searched 3 of 3 repos of acme/);
  assert.match(stderr, /\[2\/3\] two/);
  assert.deepEqual(left, [], 'the clones are removed');
});

test('two versions get one line each, with the repos that had them', async () => {
  const { status, stdout } = await org({ one: clean, two: cameAndWent }).run('--org', 'acme', '--package', 'gone@1.0.0', ...EVIL);
  assert.equal(status, 1);
  assert.match(stdout, /^gone@1\.0\.0 was in no lockfile that could be read\nevil@1\.0\.0 was in 1 repo: two$/m);
  assert.doesNotMatch(stdout, /^two: gone/m);
});

test('a branch that is not the default one is searched too', async () => {
  const { status, stdout } = await org({ one: [...clean, { branch: 'side', files: { 'package-lock.json': lock('evil') } }] }).run('--org', 'acme', ...EVIL);
  assert.equal(status, 1);
  assert.match(stdout, /^one: +still there on side$/m);
});

test('all clean says so, with the number of repos; forks are skipped and counted', async () => {
  const extra = [{ name: 'copy', fork: true }];
  const { status, stdout, stderr, calls } = await org({ one: clean, two: clean, empty: [], docs: [{ files: { 'readme.md': 'x' } }] }, { extra }).run('--org', 'acme', ...EVIL);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Searched 4 of 4 repos of acme.*2 without a lockfile.*1 fork skipped/);
  assert.match(calls, /orgs\/acme\/repos/);
  assert.match(calls, /--hostname github\.com/);
});

test('a repo that cannot be cloned is named, and the result is not clean', async () => {
  const { status, stdout, stderr } = await org({ one: clean, gone: null }).run('--org', 'acme', ...EVIL);
  assert.equal(status, 2);
  assert.match(stderr, /^Not searched: gone: /m);
  assert.match(stdout, /Searched 1 of 2 repos of acme/);
});

test('a lockfile that cannot be read makes the result incomplete', async () => {
  const { status, stderr } = await org({ one: [{ files: { 'package-lock.json': '{"lockfileVersion":1,"dependencies":{}}' } }] }).run('--org', 'acme', ...EVIL);
  assert.equal(status, 2);
  assert.match(stderr, /^one: Not read: 1 version of package-lock\.json/m);
});

test('OSV out of reach: the repo is named, not called clean', async () => {
  const { status, stderr } = await org({ one: clean }).run('--org', 'acme');
  assert.equal(status, 2);
  assert.match(stderr, /^Not searched: one: /m);
});

test('a hostile repo name never reaches git', async () => {
  for (const name of ['../../etc', '--upload-pack=touch x', 'a;touch x', '..', '\u001b[31mred']) {
    const { status, stdout, stderr } = await org({ one: clean }, { extra: [{ name, fork: false }] }).run('--org', 'acme', ...EVIL);
    assert.equal(status, 2, name);
    assert.match(stderr, /^Not searched: .*not a repository name/m);
    assert.doesNotMatch(stderr + stdout, /\u001b/);
    assert.match(stdout, /Searched 1 of 2 repos/);
  }
});

test('a hostile organization name is refused before gh is called', async () => {
  for (const name of ['../x', '-x', 'a/b', 'a?b', '']) {
    const { status, calls } = await org({ one: clean }).run(`--org=${name}`, ...EVIL);
    assert.equal(status, 2, name);
    assert.equal(calls, '', name);
  }
});

test('a list that failed, broke off or is empty is not a clean result', async () => {
  for (const [gh, said] of [['echo "HTTP 404: Not Found" >&2; exit 1', /404/], ['echo \'{"name":"one","fork":false}\'; exit 1', /list/], ['exit 0', /no repos/i], ['echo oops', /list/]]) {
    const { status, stdout, stderr } = await org({ one: clean }, { gh }).run('--org', 'acme', ...EVIL);
    assert.equal(status, 2, gh);
    assert.match(stderr, said);
    assert.equal(stdout, '');
  }
});

test('--org takes no path and goes with were-we-hit only', async () => {
  const { run } = org({ one: clean });
  assert.equal((await run('.', '--org', 'acme')).status, 2);
  const out = await new Promise((done) => { execFile('node', [resolve('src/cli.mjs'), 'scan', '--org', 'acme'], (e, _, stderr) => done({ code: e?.code, stderr })); });
  assert.equal(out.code, 2);
  assert.match(out.stderr, /--org goes with were-we-hit/);
});
