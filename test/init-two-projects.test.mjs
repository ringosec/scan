// `ringosec init --fix` gives each project folder its own job in one workflow. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const FIX = '.github/workflows/ringosec-fix.yml';
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
function repo(...folders) {
  const dir = mkdtempSync(join(tmpdir(), 'init-two-'));
  made.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
  for (const folder of folders) {
    for (const [name, body] of [['package.json', '{"scripts":{"test":"node --test"}}'], ['package-lock.json', '{"lockfileVersion":3,"packages":{"":{}}}']]) {
      const path = join(dir, folder, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
  }
  git(dir, 'add', '.');
  return dir;
}
const fix = (dir, folder = '.') => spawnSync('node', [CLI, 'init', '--fix', folder], { cwd: dir, encoding: 'utf8' });
const read = (dir) => readFileSync(join(dir, FIX), 'utf8');
const write = (dir, text) => writeFileSync(join(dir, FIX), text);
// Ruby ships a YAML parser on macOS and GitHub's runners. It takes a repeated key silently, so names are counted too.
const jobs = (text) => {
  const found = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.dump(YAML.safe_load(STDIN.read))'], { input: text, encoding: 'utf8' })).jobs;
  assert.equal(text.match(/^  [\w-]+:$/gm).filter((l) => l.startsWith('  fix')).length, Object.keys(found).filter((k) => k.startsWith('fix')).length, text);
  return found;
};
const paths = (text) => Object.values(jobs(text)).map((j) => j.with.path ?? '.');
function setUp(...folders) {
  const dir = repo(...folders);
  assert.equal(fix(dir, folders[0]).status, 0);
  return dir;
}

test('api, then web: one workflow with both jobs, alike but for the folder', () => {
  const dir = setUp('api', 'web');
  const first = read(dir);
  const r = fix(dir, 'web');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const text = read(dir);
  assert.ok(text.startsWith(first), text);
  const all = jobs(text);
  assert.deepEqual(paths(text), ['api', 'web']);
  const [a, b] = Object.values(all);
  assert.deepEqual({ ...a, with: { ...a.with, path: 'web' } }, b);
  assert.equal(b.with['dry-run'], true);
  for (const folder of ['api', 'web']) {
    const again = fix(dir, folder);
    assert.equal(again.status, 0, again.stdout);
    assert.match(again.stdout, /already set up/);
  }
  assert.equal(read(dir), text);
});

test('an edited first job is unchanged, byte for byte', () => {
  for (const eol of ['\n', '\r\n']) {
    const dir = setUp('api', 'web');
    const mine = read(dir).replace('      dry-run: true', '      dry-run: false\n      test-command: |\n        npm run build\n        npm run check # mine')
      .replace('  fix:\n', '  # my note\n  weekly:\n').replaceAll('\n', eol);
    write(dir, mine);
    const r = fix(dir, 'web');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const text = read(dir);
    assert.ok(text.startsWith(mine), text);
    assert.equal(text.includes('\r\n'), eol === '\r\n');
    assert.doesNotMatch(text.replaceAll('\r\n', ''), eol === '\r\n' ? /\n/ : /\r/);
    const all = jobs(text);
    assert.equal(all.weekly.with['test-command'], 'npm run build\nnpm run check # mine\n');
    assert.deepEqual(paths(text), ['api', 'web']);
    assert.equal(fix(dir, 'api').status, 0);
  }
});

test('the root project and a folder, in either order, and two folders with one short name', () => {
  for (const [one, two, want] of [['.', 'web', ['.', 'web']], ['web', '.', ['web', '.']], ['a/b', 'a-b', ['a/b', 'a-b']]]) {
    const dir = repo(one, two);
    for (const folder of [one, two]) assert.equal(fix(dir, folder).status, 0, folder);
    assert.deepEqual(paths(read(dir)), want);
  }
});

test('a repo with one project gets the same file as before', () => {
  const dir = setUp('web');
  const text = read(dir);
  assert.match(text, /\n  fix:\n    permissions:\n(.*\n){3}    uses: \S+\n    with:\n      path: 'web'\n      dry-run: true\n$/);
  assert.match(fix(dir, 'web').stdout, /already set up/);
  assert.equal(read(dir), text);
});

test('a file that cannot be appended to is left alone, and the job to paste is printed', () => {
  for (const change of [
    (t) => `${t}concurrency: mine\n`,
    (t) => t.replace('jobs:\n', 'jobs: # flow\n').replace(/  fix:\n[\s\S]*$/, (job) => job.replace(/^  /gm, '    ')),
    (t) => t.replace("path: 'api'", 'path: ${{ vars.FOLDER }}'),
  ]) {
    const dir = setUp('api', 'web');
    const mine = change(read(dir));
    write(dir, mine);
    const r = fix(dir, 'web');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(read(dir), mine);
    assert.match(r.stdout, /nothing was written/);
    const job = r.stdout.slice(r.stdout.indexOf('\n  fix'));
    assert.deepEqual(paths(`jobs:${job}`), ['web']);
  }
});

test('the suggested commands name every folder found', () => {
  const r = fix(repo('api', 'web'));
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stdout, /^  ringosec init --fix api\n  ringosec init --fix web$/m);
});

test('still in dry run: init --fix run again says how to get the pull request', () => {
  const dir = setUp('web');
  const again = fix(dir, 'web');
  assert.equal(again.status, 0, again.stdout);
  assert.match(again.stdout, /already set up[^]*still a dry run[^]*change `dry-run` to false in \.github\/workflows\/ringosec-fix\.yml/);
  assert.equal(fix(dir, 'web').stdout, again.stdout, 'and it changed nothing');
  // Also when only the owner's settings differ.
  write(dir, `# ours\n${read(dir)}`);
  assert.match(fix(dir, 'web').stdout, /up to date[^]*still a dry run/);
});

test('not a dry run, or not known to be one: init --fix says what it did before', () => {
  const dir = setUp('web');
  const text = read(dir);
  for (const value of ['dry-run: false', 'dry-run: ${{ vars.DRY }}', '# no such setting']) {
    write(dir, text.replace(/^( +)dry-run: true/m, (_, i) => i + value));
    const { stdout, status } = fix(dir, 'web');
    assert.equal(status, 0, stdout);
    assert.doesNotMatch(stdout, /still a dry run/, value);
  }
});

test('two jobs: only the one of this folder counts', () => {
  const dir = setUp('api', 'web');
  fix(dir, 'web');
  write(dir, read(dir).replace(/^( +)dry-run: true/m, '$1dry-run: false')); // the first job, api
  assert.doesNotMatch(fix(dir, 'api').stdout, /still a dry run/);
  assert.match(fix(dir, 'web').stdout, /still a dry run/);
});
