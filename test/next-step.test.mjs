// `ringosec scan` ends with one next step (flows.md B, task G1), against a local OSV stub. Never the live API.
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
const folder = (files, git = true) => {
  const dir = mkdtempSync(join(tmpdir(), 'next-step-'));
  made.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  if (git) {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
  }
  return dir;
};
const lock = (...names) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) } });
const OK = 'export const a = 1;\n';
const BAD = 'export const run = (input) => eval(input);\n';

let server, url;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    // A package is named after the advisories it has: "fix", "nofix" or neither.
    if (req.url === '/v1/querybatch') {
      return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: q.package.name === 'clean' ? [] : [{ id: q.package.name }] })) }));
    }
    const id = req.url.split('/').pop();
    const events = [{ introduced: '0' }, ...(id === 'fix' ? [{ fixed: '2.0.0' }] : [])];
    res.end(JSON.stringify({ id, summary: 'bad', affected: [{ package: { ecosystem: 'npm', name: id }, ranges: [{ type: 'SEMVER', events }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const scan = (dir, { args = [], api = url, cwd } = {}) => new Promise((done) => execFile('node', [CLI, 'scan', dir, ...args],
  { cwd, env: { ...process.env, RINGOSEC_OSV_URL: api }, timeout: 60_000 },
  (err, stdout) => done({ code: err ? err.code : 0, stdout })));

async function check(files, exit, step, options = {}) {
  const r = await scan(folder(files, options.git), options);
  assert.equal(r.code, exit, r.stdout);
  const steps = r.stdout.split('\n').filter((line) => line.startsWith('Next: '));
  assert.equal(steps.length, 1, r.stdout);
  assert.match(steps[0], step);
  assert.ok(r.stdout.trimEnd().endsWith(steps[0]), 'the next step is the last line');
  // `ringosec fix` is not a command in this build.
  assert.doesNotMatch(r.stdout, /ringosec fix/);
}

test('clean, npm lockfile', () => check({ 'a.js': OK, 'package.json': '{}', 'package-lock.json': lock('clean') }, 0, /keep it that way: run `ringosec init --fix`/));

const PNPM = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";
const TODAY = /keep it that way: run `ringosec init` to scan the code on every pull request\.$/;

test('clean, pnpm lockfile', () => check({ 'a.js': OK, 'pnpm-lock.yaml': PNPM }, 0, TODAY));

test('clean, Yarn lockfile', () => check({ 'a.js': OK, 'package.json': '{}', 'yarn.lock': '# yarn lockfile v1\n' }, 0, TODAY));

test('npm-shrinkwrap.json, which npm installs from and we cannot read', () => check({ 'a.js': OK, 'package-lock.json': lock('clean'), 'npm-shrinkwrap.json': lock('clean') }, 2, /this lockfile is not supported yet, so dependencies were not checked/));

// `init --fix` sets up a project in a folder too.
test('clean in a subfolder, no lockfile at the top of the repository', async () => {
  const dir = folder({ 'web/a.js': OK, 'web/package.json': '{}', 'web/package-lock.json': lock('clean') });
  const r = await scan(join(dir, 'web'));
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout.trimEnd().split('\n').at(-1), /keep it that way: run `ringosec init --fix`/);
});

// Run from inside the folder, as a user does, so the command named is relative to it.
async function below(files, last) {
  const dir = folder({ 'a.js': OK, ...files });
  const r = await scan('.', { cwd: dir });
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.stdout.trimEnd().split('\n').at(-1), last);
  assert.equal(r.stdout.match(/^Next: /gm).length, 1);
}

test('a lockfile only in web/', () => below({ 'web/package-lock.json': lock('fix') },
  'Next: run `ringosec scan web` to check the dependencies there.'));

test('lockfiles in several folders, one we cannot read', () => below(
  { 'web/package-lock.json': lock('clean'), 'api/pnpm-lock.yaml': PNPM, 'old/package-lock.json': '{"lockfileVersion":1}', 'x/y/package-lock.json': lock('clean') },
  'Next: run `ringosec scan api` to check the dependencies there. 2 more folders have a lockfile.'));

test('a folder name that needs quoting', () => below(
  { "it's $(x)\u001b\u202e/package-lock.json": lock('clean'), 'web/package-lock.json': lock('clean') },
  "Next: run `ringosec scan 'it'\\''s $(x)'` to check the dependencies there. 1 more folder has a lockfile."));

test('a folder name that starts with a dash', () => below({ '-web/package-lock.json': lock('clean') },
  'Next: run `ringosec scan ./-web` to check the dependencies there.'));

test('advisories with a fix', () => check({ 'a.js': BAD, 'package.json': '{}', 'package-lock.json': lock('fix', 'nofix').replace('"":{}', '"":{"dependencies":{"fix":"1.0.0"}}') }, 1, /upgrade .* "fixed in".*`ringosec init --fix`/));

test('code findings, no advisory with a fix', () => check({ 'a.js': BAD, 'package-lock.json': lock('nofix') }, 1, /lines listed under Code.*`ringosec init`/));

test('advisories with no fix only', () => check({ 'package.json': '{}', 'a.js': OK, 'package-lock.json': lock('nofix') }, 1, /no fixed version .*`ringosec init --fix`/));

const OLD_PNPM = /^Next: this lockfile is from an older pnpm\. With pnpm 9 or later, `pnpm install --lockfile-only` writes a new one\. That can also change versions, so review it, then run `ringosec scan` again\.$/;
test('an old pnpm lockfile', () => check({ 'a.js': OK, 'pnpm-lock.yaml': "lockfileVersion: '6.0'\n" }, 2, OLD_PNPM));

test('an older pnpm lockfile, with the version unquoted', () => check({ 'a.js': OK, 'pnpm-lock.yaml': 'lockfileVersion: 5.4\n' }, 2, OLD_PNPM));

test('a pnpm lockfile newer than we read', () => check({ 'a.js': OK, 'pnpm-lock.yaml': "lockfileVersion: '10.0'\n" }, 2, /not supported yet.*Code results above/));

test('a pnpm lockfile version we cannot read', () => check({ 'a.js': OK, 'pnpm-lock.yaml': 'lockfileVersion: next\n' }, 2, /not supported yet.*Code results above/));

test('an empty pnpm lockfile', () => check({ 'a.js': OK, 'pnpm-lock.yaml': '' }, 2, /`pnpm install --lockfile-only`/));

test('no lockfile', () => check({ 'a.js': OK, 'package.json': '{"dependencies":{"left-pad":"1.3.0"}}' }, 2, /`npm install --package-lock-only`/));

test('an old lockfile', () => check({ 'a.js': OK, 'package-lock.json': '{"lockfileVersion":1}' }, 2, /`npm install --package-lock-only`/));

test('no network', () => check({ 'a.js': OK, 'package-lock.json': lock('fix') }, 2, /can reach api\.osv\.dev/, { api: 'http://127.0.0.1:1' }));

test('not a git repository', () => check({ 'package-lock.json': lock('clean') }, 2, /git repository/, { git: false }));

// An unreadable file gives a real entry in code.crashes; with no other file, the code check does not run.
async function unreadable(files, step) {
  const dir = folder({ ...files, 'locked.js': OK, 'package-lock.json': lock('clean') });
  chmodSync(join(dir, 'locked.js'), 0);
  const r = await scan(dir);
  assert.equal(r.code, 2, r.stdout);
  assert.match(r.stdout, step);
}

test('a file that could not be checked', () => unreadable({ 'a.js': OK }, /\nNext: check the files listed as "not checked" by hand/));

test('no file could be checked', () => unreadable({}, /\nNext: check that the files in this folder can be read/));

test('nothing is added to --json', async () => {
  for (const files of [{ 'a.js': OK, 'package-lock.json': lock('clean') }, { 'a.js': OK }]) {
    const { stdout } = await scan(folder(files), { args: ['--json'] });
    assert.deepEqual(Object.keys(JSON.parse(stdout)), ['schemaVersion', 'code', 'dependencies']);
    assert.doesNotMatch(stdout, /Next: /);
  }
});
