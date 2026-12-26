// `ringosec init` scans pushes to the default branch, and `init --fix` refuses up front what planning refuses. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const SCAN = '.github/workflows/ringosec.yml';
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
function repo(branch, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'init-upfront-'));
  made.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
const run = (...args) => spawnSync('node', [CLI, 'init', ...args], { encoding: 'utf8' });
// Ruby ships a YAML parser on macOS and GitHub's runners.
const yaml = (text) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.dump(YAML.safe_load(STDIN.read))'], { input: text, encoding: 'utf8' }));
function written(dir) {
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(join(dir, SCAN), 'utf8');
  return { text, out: r.stdout, branches: yaml(text).true.push.branches };
}
const originHead = (dir, branch) => {
  git(dir, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`);
};

test('a push to the default branch is scanned: origin/HEAD first, else the current branch', () => {
  assert.deepEqual(written(repo('develop')).branches, ['develop']);
  const cloned = repo('feature/x');
  originHead(cloned, 'release/2.x');
  assert.deepEqual(written(cloned).branches, ['release/2.x']);
});

test('main, master and no branch at all keep the file as it was', () => {
  const today = written(repo('main'));
  assert.ok(today.text.includes('    branches: [main, master]\n'));
  const detached = repo('develop');
  git(detached, 'checkout', '-q', '--detach');
  const onMain = repo('develop');
  originHead(onMain, 'main');
  // No origin/HEAD (`git remote add`, then push), run from a feature branch: main is still the one to scan.
  const feature = repo('add-ringo');
  git(feature, 'update-ref', 'refs/heads/main', 'HEAD');
  for (const dir of [repo('master'), detached, onMain, feature]) assert.equal(written(dir).text, today.text);
});

// Each name is valid for git. The expected value is the GitHub filter pattern that matches that name only.
test('a hostile branch name stays one exact branch filter', () => {
  for (const [branch, pattern] of [
    ["it's", "it's"],
    ['a"b', 'a"b'],
    ['#x', '#x'],
    ['a,b]', 'a,b\\]'],
    ['!x', '\\!x'],
    ['x!', 'x!'],
    ['a+b', 'a\\+b'],
    ["'],tags,{x}#", "'\\],tags,{x}#"],
    ["$'$&", "$'$&"],
  ]) {
    const { text, branches } = written(repo(branch));
    assert.deepEqual(branches, [pattern], branch);
    assert.deepEqual(yaml(text).permissions, { contents: 'read' });
  }
});

test('a name the workflow cannot hold keeps main and master and says so', () => {
  for (const branch of ['a${{github.token}}', 'a\u2028b', 'a\u0085b', 'a\u200bb']) {
    const { out, branches } = written(repo(branch));
    assert.deepEqual(branches, ['main', 'master'], JSON.stringify(branch));
    assert.match(out, /Your default branch has a name this file cannot hold\. Add it under `push:` > `branches:` by hand\./);
    assert.doesNotMatch(out, /github\.token/);
  }
});

const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': {} } });
const WHY = /the repo has a git or file dependency, "(tool|x)"; only registry dependencies and linked folders inside the project are supported\. No file was written\./;

for (const [name, files] of [
  ['a file: dependency', { 'package.json': '{"dependencies":{"tool":"file:./tool"}}', 'package-lock.json': LOCK }],
  ['a git dependency', { 'package.json': '{"devDependencies":{"tool":"acme/tool"}}', 'package-lock.json': LOCK }],
  ['a git package in the lockfile', { 'package.json': '{}', 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/x': { version: '1.0.0', resolved: 'git+ssh://git@github.com/a/x.git' } } }) }],
]) {
  test(`init --fix with ${name}: the planning reason, exit 2, no file`, () => {
    const dir = repo('main', files);
    const r = run('--fix', dir);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, WHY);
    assert.equal(r.stdout.trim().split('\n').length, 1, r.stdout);
    assert.ok(!existsSync(join(dir, '.github')));
  });
}

test('the README says so in the weekly fix section', () => {
  const section = readFileSync('README.md', 'utf8').split('## Weekly fix PR')[1].split('\n## ')[0];
  assert.match(section, /With any other git or file dependency no PR can be opened, and `ringosec init --fix` writes no file\./);
});
