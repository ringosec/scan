// The first command someone types: when it cannot work, or leaves files out, the output says what is wrong.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const PKG = { 'package.json': '{"name":"x"}' };

function repo(tracked, untracked = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'first-command-'));
  made.push(dir);
  const write = (files) => { for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body); };
  spawnSync('git', ['init', '-q'], { cwd: dir });
  write(tracked);
  spawnSync('git', ['add', '-A'], { cwd: dir });
  write(untracked);
  return dir;
}

function run(cwd, ...args) {
  // No case here has a package to look up, so a call to OSV would be a bug: the port is closed.
  const r = spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, RINGOSEC_OSV_URL: 'http://127.0.0.1:9' } });
  return { code: r.status, out: r.stdout, err: r.stderr, next: r.stdout.trimEnd().split('\n').at(-1) };
}

test('a folder that does not exist is named as such', () => {
  const dir = repo(PKG);
  for (const command of ['scan', 'init']) {
    const r = run(dir, command, 'nope');
    assert.equal(r.code, 2);
    assert.equal(r.err, 'ringosec: there is no folder nope\n');
    assert.equal(r.out, '');
  }
});

test('a file instead of a folder', () => {
  const r = run(repo(PKG), 'scan', 'package.json');
  assert.equal(r.code, 2);
  assert.equal(r.err, 'ringosec: package.json is not a folder\n');
});

test('--json still answers in JSON for a missing folder', () => {
  const r = run(repo(PKG), 'scan', 'nope', '--json');
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.out).code.ran, false);
});

test('new files that git does not track yet are counted, and the result is not called clean', () => {
  const dir = repo({ ...PKG, '.gitignore': 'ignored.js\n' }, { 'a.js': 'eval(process.argv[2]);\n', 'b.ts': 'export {};\n', 'ignored.js': 'eval(1);\n', 'notes.txt': '' });
  const r = run(dir, 'scan');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^ {2}2 new files are not in git yet and were not checked$/m);
  assert.doesNotMatch(r.out, /clean/);
  assert.match(r.next, /^Next: run `git add` on the new files, then `ringosec scan` again\.$/);
  assert.equal('untracked' in JSON.parse(run(dir, 'scan', '--json').out).code, false);
});

test('one new file next to tracked ones', () => {
  const r = run(repo({ ...PKG, 'a.js': 'export const a = 1;\n' }, { 'b.js': 'export const b = 1;\n' }), 'scan');
  assert.match(r.out, /^ {2}1 new file is not in git yet and was not checked$/m);
  assert.doesNotMatch(r.out, /clean:/);
});

test('with every file in git the result is still clean', () => {
  const r = run(repo({ ...PKG, 'a.js': 'export const a = 1;\n' }), 'scan');
  assert.match(r.out, /^clean: /m);
  assert.doesNotMatch(r.out, /not in git/);
});

test('no package.json: say so, and leave out the npm advice', () => {
  const r = run(repo({ 'a.js': 'export const a = 1;\n' }), 'scan');
  assert.equal(r.code, 2);
  assert.equal(r.next, 'Next: there is no package.json here, so only the code was checked. To check dependencies, run `ringosec scan` on the folder that has it.');
});

test('--version prints the version in package.json', () => {
  const r = run(repo(PKG), '--version');
  assert.equal(r.code, 0);
  assert.equal(r.out, `${JSON.parse(readFileSync('package.json', 'utf8')).version}\n`);
  assert.match(r.out, /^\d+\.\d+\.\d+\n$/);
});

test('the usage error names every command', () => {
  assert.match(run(repo(PKG), 'scna').err, /^ringosec: unknown command "scna": the commands are scan, new, done, were-we-hit and init\n/);
});

test('only a command written wrong prints the usage', () => {
  for (const args of [['scan', '--wat'], ['new', '--json'], ['new', '--base']]) {
    const r = run(repo(PKG), ...args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, new RegExp(`\\n\\nusage: ringosec ${args[0]} `), args.join(' '));
  }
  const failed = run(repo(PKG), 'new', '--base', 'nope');
  assert.equal(failed.code, 2);
  assert.doesNotMatch(failed.err, /usage:/);
});
