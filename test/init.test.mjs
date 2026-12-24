// `ringosec init` writes the scan workflow (flows.md C, task G2). Real git repos in tmp. No network.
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
function repo(files = {}, remote = 'git@github.com:acme/app.git') {
  const dir = mkdtempSync(join(tmpdir(), 'init-'));
  made.push(dir);
  git(dir, 'init', '-q');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
const run = (...args) => spawnSync('node', [CLI, ...args], { encoding: 'utf8' });
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
// Ruby ships a YAML parser on macOS and GitHub's runners, so the package needs none. YAML 1.1 reads `on` as true.
const yaml = (text) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.dump(YAML.safe_load(STDIN.read))'], { input: text, encoding: 'utf8' }));
const pinned = (text) => {
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length, text);
  for (const ref of uses) assert.match(ref, /^[\w./-]+@[0-9a-f]{40}$/);
  return uses;
};
const nothingCommitted = (dir) => {
  assert.equal(git(dir, 'rev-list', '--count', '--all').trim(), '1');
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
};

test('init writes a valid, pinned scan workflow with least permissions, shows it, commits nothing', () => {
  const dir = repo();
  const r = run('init', dir);
  assert.equal(r.status, 0, r.stderr);
  const text = read(dir, SCAN);
  assert.ok(r.stdout.includes(text), 'the file is shown');
  assert.match(r.stdout, /Nothing was committed/);
  const doc = yaml(text);
  assert.ok('pull_request' in doc.true);
  assert.deepEqual(doc.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(doc.jobs), ['scan']);
  assert.deepEqual(doc.jobs.scan.permissions, { actions: 'read', contents: 'read', 'security-events': 'write' });
  pinned(text);
  const [, action, upload] = doc.jobs.scan.steps;
  assert.equal(action.with['fail-on'], 'none');
  assert.equal(upload['continue-on-error'], true, 'no code scanning must not fail the job');
  nothingCommitted(dir);
});

test('init from a subfolder writes at the repository root', () => {
  const dir = repo({ 'pkg/a.js': '' });
  assert.equal(run('init', join(dir, 'pkg')).status, 0);
  assert.ok(existsSync(join(dir, SCAN)));
  assert.ok(!existsSync(join(dir, 'pkg', SCAN)));
});

test('init never overwrites: it prints the difference and stops', () => {
  const dir = repo({ [SCAN]: 'name: mine\n' });
  const r = run('init', dir);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(read(dir, SCAN), 'name: mine\n');
  assert.match(r.stdout, /already exists/);
  assert.match(r.stdout, /^-name: mine$/m);
  assert.match(r.stdout, /^\+name: ringosec$/m);
  nothingCommitted(dir);
});

test('init a second time changes nothing and says so', () => {
  const dir = repo();
  run('init', dir);
  const r = run('init', dir);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /already set up/);
});

test('a repo that is not on GitHub gets a CI recipe and no file', () => {
  const dir = repo({}, 'git@gitlab.com:acme/app.git');
  const r = run('init', dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ringosec scan/);
  assert.ok(!existsSync(join(dir, '.github')));
});

test('no remote yet, or an SSH alias in a repo that has .github, still gets the workflow', () => {
  for (const dir of [repo({}, null), repo({ '.github/x': '' }, 'git@work:acme/app.git'), repo({}, 'https://github.com/acme/app')]) {
    assert.equal(run('init', dir).status, 0);
    assert.ok(existsSync(join(dir, SCAN)));
  }
});

test('outside a git repository: one sentence, no file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'init-'));
  made.push(dir);
  const r = run('init', dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not in a git repository/);
  assert.ok(!existsSync(join(dir, '.github')));
});

// `ringosec init --fix` writes the weekly workflow (flows.md D, task G3).
const FIX = '.github/workflows/ringosec-fix.yml';
// init --fix writes only where the weekly run can read a lockfile.
const NPM = { 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}' };

test('init --fix writes the weekly workflow: dry run on, least permissions, and prints the setting', () => {
  const dir = repo(NPM);
  const r = run('init', '--fix', dir);
  assert.equal(r.status, 0, r.stderr);
  const text = read(dir, FIX);
  assert.ok(r.stdout.includes(text), 'the file is shown');
  assert.match(r.stdout, /Settings > Actions > General/);
  assert.match(r.stdout, /Allow GitHub Actions to create and approve pull requests/);
  assert.match(r.stdout, /organization/);
  assert.match(r.stdout, /Nothing was committed/);
  const doc = yaml(text);
  assert.ok('schedule' in doc.true && 'workflow_dispatch' in doc.true);
  assert.deepEqual(doc.permissions, {});
  assert.deepEqual(Object.keys(doc.jobs), ['fix']);
  // What the called workflow's jobs ask for, and nothing else.
  assert.deepEqual(doc.jobs.fix.permissions, { contents: 'write', 'pull-requests': 'write' });
  // A literal: a scheduled run has no inputs, and must not open a PR either.
  assert.deepEqual(doc.jobs.fix.with, { 'dry-run': true });
  const [ref] = pinned(text);
  assert.ok(!existsSync(join(dir, SCAN)), 'only the weekly workflow');
  nothingCommitted(dir);

  // The pinned commit holds the workflow, and that workflow takes dry-run.
  const [, file, sha] = ref.match(/^ringosec\/scan\/(.+)@(.+)$/);
  const called = spawnSync('git', ['show', `${sha}:${file}`], { encoding: 'utf8' });
  // A shallow CI checkout may not have the commit.
  if (called.status === 0) assert.match(called.stdout, /workflow_call:[\s\S]*\bdry-run:/);
});

test('both workflows pin the same commit of this Action, and it runs on Node 24', () => {
  const dir = repo(NPM);
  for (const args of [['init', dir], ['init', '--fix', dir]]) assert.equal(run(...args).status, 0);
  const ours = [SCAN, FIX].flatMap((file) => pinned(read(dir, file))).filter((ref) => ref.startsWith('ringosec/scan'));
  const shas = new Set(ours.map((ref) => ref.split('@')[1]));
  assert.equal(ours.length, 2);
  assert.equal(shas.size, 1, ours.join(' '));
  const action = spawnSync('git', ['show', `${[...shas][0]}:action.yml`], { encoding: 'utf8' });
  // A shallow CI checkout may not have the commit.
  if (action.status === 0) assert.match(action.stdout, /using: node24/);
});

test('init --fix never overwrites, and keeps a second run quiet', () => {
  const dir = repo({ ...NPM, [FIX]: 'name: mine\n' });
  const r = run('init', '--fix', dir);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(read(dir, FIX), 'name: mine\n');
  assert.match(r.stdout, /^-name: mine$/m);
  const fresh = repo(NPM);
  run('init', '--fix', fresh);
  assert.match(run('init', '--fix', fresh).stdout, /already set up/);
});

test('init --fix off GitHub writes nothing and says why', () => {
  const dir = repo({}, 'git@gitlab.com:acme/app.git');
  const r = run('init', '--fix', dir);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /github\.com only/);
  assert.ok(!existsSync(join(dir, '.github')));
});

test('--fix belongs to init', () => {
  const r = run('scan', '--fix', repo());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--fix/);
});
