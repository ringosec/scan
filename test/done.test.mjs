// `ringosec done`: is the fix on this branch finished? A wrong "Done" is the worst answer, so each way to get one is here.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { startStub } from './stub.mjs';
import { done as check } from '../src/done.mjs';

const EVAL = 'export const run = (x) => eval(x);\n';
const FIXED = 'export const run = (x) => JSON.parse(x);\n';
const lock = (version) => JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { bad: '*' } }, 'node_modules/bad': { version } } });
const pkg = (testScript) => JSON.stringify({ name: 'x', dependencies: { bad: '*' }, ...(testScript && { scripts: { test: testScript } }) });
const PASS = 'node -e "process.exit(0)"', FAIL = 'node -e "console.log(\'one test broke\');process.exit(1)"';

function repo(t, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-done-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000 }).trim();
  const write = (more) => { for (const [name, text] of Object.entries(more)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); } };
  git('init', '-qb', 'main');
  write(files);
  git('add', '-A'); git('commit', '-qm', 'x');
  return { dir, git, write };
}
const done = (dir, args = [], env = {}, path = '.') => new Promise((end) => {
  const child = spawn('node', [resolve('src/cli.mjs'), 'done', path, '--base', 'main', ...args], { cwd: dir, env: { ...process.env, ...env } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  child.on('close', (code) => end({ code, out }));
});
const start = { 'a.mjs': EVAL, 'package.json': pkg(PASS), 'package-lock.json': lock('1.0.0') };

test('the finding is gone, nothing is new and the tests pass: done, also before a commit', async (t) => {
  const { dir, write, git } = repo(t, start);
  write({ 'a.mjs': FIXED });
  const r = await done(dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^Done\b/);
  assert.match(r.out, /gone: a\.mjs:1 /);
  assert.equal(git('status', '--porcelain'), 'M a.mjs');
  assert.equal(git('worktree', 'list').split('\n').length, 1);
});

test('not done: nothing is gone, a finding moved, or one is new in a file git does not track', async (t) => {
  const { dir, write } = repo(t, start);
  assert.match((await done(dir)).out, /^Not done: no finding is gone/);
  rmSync(join(dir, 'a.mjs'));
  write({ 'b.mjs': `\n${EVAL}` });
  const moved = await done(dir);
  assert.equal(moved.code, 1, moved.out);
  assert.match(moved.out, /^Not done: no finding is gone/);
  write({ 'a.mjs': FIXED, 'b.mjs': 'export const other = (y) => eval(y + 1);\n' });
  const added = await done(dir);
  assert.equal(added.code, 1, added.out);
  assert.match(added.out, /^Not done: this change adds 1 finding\b/);
  assert.match(added.out, /new: b\.mjs:1 /);
});

test('not done: the tests fail, with their last lines', async (t) => {
  const { dir, write } = repo(t, { ...start, 'package.json': pkg(FAIL) });
  write({ 'a.mjs': FIXED });
  const r = await done(dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^Not done: the tests fail/);
  assert.match(r.out, /one test broke/);
  assert.equal((await done(dir, ['--test', PASS])).code, 0);
});

test('not done: the file no longer parses, so its finding only looks gone', async (t) => {
  const { dir, write } = repo(t, start);
  write({ 'a.mjs': 'export const run = (x => {\n' });
  const r = await done(dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^Not done: a\.mjs cannot be read/);
});

test('needs a person: the finding is silenced, tests are removed or changed away, or there are none', async (t) => {
  const { dir, write } = repo(t, { ...start, 'a.test.mjs': 'export {};\n' });
  write({ 'a.mjs': `/* eslint-disable */\n${EVAL}` });
  const hidden = await done(dir);
  assert.equal(hidden.code, 3, hidden.out);
  assert.match(hidden.out, /^Needs a person: .*comment/);
  write({ 'a.mjs': FIXED });
  rmSync(join(dir, 'a.test.mjs'));
  assert.match((await done(dir)).out, /^Needs a person: .*a\.test\.mjs/);
  write({ 'a.test.mjs': 'export {};\n', 'package.json': pkg('exit 0') });
  assert.match((await done(dir)).out, /^Needs a person: .*test script/);
  const none = repo(t, { 'a.mjs': EVAL });
  none.write({ 'a.mjs': FIXED });
  const r = await done(none.dir);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /^Needs a person: .*--test/);
});

test('needs a person: a test is skipped, or the code moved to a folder that is not scanned', async (t) => {
  const skipped = repo(t, { ...start, 'a.test.mjs': "test('a', () => {});\n" });
  skipped.write({ 'a.mjs': FIXED, 'a.test.mjs': "test.skip('a', () => {});\n" });
  const r = await done(skipped.dir);
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /^Needs a person: a\.test\.mjs now leaves tests out/);
  const removed = repo(t, { ...start, 'test/a.mjs': "check('a');\n" });
  removed.write({ 'a.mjs': FIXED });
  rmSync(join(removed.dir, 'test/a.mjs'));
  const g = await done(removed.dir);
  assert.equal(g.code, 3, g.out);
  assert.match(g.out, /^Needs a person: the test file test\/a\.mjs is gone/);
  const moved = repo(t, start);
  rmSync(join(moved.dir, 'a.mjs'));
  moved.write({ 'dist/a.mjs': EVAL });
  const m = await done(moved.dir);
  assert.equal(m.code, 3, m.out);
  assert.match(m.out, /^Needs a person: .*dist\/a\.mjs, which is not scanned/);
});

test('an upgrade is done when its advisory is gone, not when it moves to another vulnerable version', async (t) => {
  const stub = await startStub({ vulns: [{ id: 'GHSA-1', name: 'bad', versions: ['1.0.0', '1.1.0'], affected: [] }] });
  t.after(() => stub.close());
  const { dir, write } = repo(t, start), env = { RINGOSEC_OSV_URL: stub.url };
  write({ 'package-lock.json': lock('1.1.0') });
  assert.match((await done(dir, [], env)).out, /^Not done: no finding is gone/);
  write({ 'package-lock.json': lock('2.0.0') });
  const r = await done(dir, ['--json'], env);
  assert.equal(r.code, 0, r.out);
  const { verdict, gone, added } = JSON.parse(r.out);
  assert.deepEqual([verdict, gone.length, added.length], ['done', 1, 0]);
  assert.equal((await done(dir, [], { RINGOSEC_OSV_URL: 'http://127.0.0.1:9' })).code, 2);
});

test('nothing changed: the answer comes without a copy of the start commit or a scan', async (t) => {
  const { dir } = repo(t, { 'a.mjs': FIXED });
  const scan = () => assert.fail('nothing to scan');
  const r = await check(dir, 'HEAD', { code: scan, dependencies: scan });
  assert.deepEqual([r.verdict, r.next], ['not done', 'nothing has changed yet']);
});

test('needs a person: a test that was there is weaker, or the snapshots or the settings of the test runner changed', async (t) => {
  const TESTS = "test('one', () => equal(add(1, 1), 2));\ntest('two', () => equal(add(2, 2), 4));\n";
  const old = { 'a.test.mjs': TESTS, 'test.js': TESTS, 'spec/a.js': TESTS, 'a.snap': 'x = 1;\n', 'vitest.config.mjs': 'export default {};\n' };
  const { dir, git, write } = repo(t, { ...start, ...old });
  // The scanner has its own tests; a stand-in for it keeps these cases quick.
  const code = (at, _, only) => ({ ran: true, list: only, unparsed: [], crashes: [], suppressed: 0,
    findings: only.includes('a.mjs') && readFileSync(join(at, 'a.mjs'), 'utf8') === EVAL ? [{ file: 'a.mjs', line: 1, rule: 'eval', message: 'eval' }] : [] });
  const answer = () => check(dir, 'main', { code, dependencies: () => ({ ran: true, advisories: [] }) });
  for (const [file, text, why] of [
    ['a.test.mjs', TESTS.split('\n')[0] + '\n', /a\.test\.mjs lost or changed a line/],
    ['a.test.mjs', TESTS.replace(', 4)', ', 3)'), /a\.test\.mjs lost or changed a line/],
    ['a.test.mjs', '', /a\.test\.mjs lost or changed a line/],
    ['test.js', '', /test\.js lost or changed a line/],
    ['spec/a.js', '', /spec\/a\.js lost or changed a line/],
    ['a.snap', 'x = 2;\n', /the snapshot a\.snap changed/],
    ['vitest.config.mjs', "export default { test: { exclude: ['a.test.mjs'] } };\n", /the test settings in vitest\.config\.mjs changed/],
    ['.mocharc.json', '{"ignore":["a.test.mjs"]}\n', /the test settings in \.mocharc\.json changed/],
    ['package.json', JSON.stringify({ ...JSON.parse(pkg(PASS)), mocha: { ignore: ['a.test.mjs'] } }), /the test settings in package\.json changed/],
  ]) {
    write({ 'a.mjs': FIXED, [file]: text });
    const r = await answer();
    assert.equal(r.verdict, 'needs a person', `${file}: ${r.why}`);
    assert.match(r.why, why);
    git('checkout', '-q', '.'); git('clean', '-qfd');
  }
  // Added tests, a new snapshot and white space take nothing away.
  write({ 'a.mjs': FIXED, 'a.test.mjs': `// more\n\n${TESTS.replace('() =>', '()  =>')}test('three', () => equal(add(0, 0), 0));\n`, 'b.test.mjs': TESTS, 'b.snap': 'y = 1;\n' });
  const more = await answer();
  assert.equal(more.verdict, 'done', more.why);
});

test('inside a folder of the repo: the right file names, and never done when something outside it changed', async (t) => {
  const TWO = 'export const run = (x) => eval(x);\nexport const more = (y) => eval(y + 1);\n';
  const { dir, write, git } = repo(t, { 'a/app.js': TWO, 'a/package.json': pkg(PASS), 'b/other.js': FIXED, 'b/b.test.mjs': 'test();\n', 'package-lock.json': lock('1.0.0') });
  const at = join(dir, 'a');
  write({ 'a/app.js': `${FIXED}${TWO.split('\n')[1]}\n` });
  for (const r of [await done(at), await done(dir, [], {}, 'a')]) {
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^Done: 1 finding gone/);
    assert.match(r.out, /^ {2}gone: app\.js:1 /m);
  }
  // A changed file, one git does not track, a weaker test and a lockfile at the top.
  for (const [file, text] of [['b/other.js', EVAL], ['new.js', EVAL], ['b/b.test.mjs', ''], ['package-lock.json', lock('1.0.1')]]) {
    write({ [file]: text });
    const r = await done(at);
    assert.equal(r.code, 3, `${file}: ${r.out}`);
    assert.ok(r.out.includes(file), r.out);
    assert.match(r.out, /^Next: run `ringosec done` at the top of the repo/m);
    git('checkout', '-q', 'b', 'package-lock.json'); git('clean', '-qfd');
  }
  write({ 'a/app.js': FIXED, 'b/1.js': '', 'b/2.js': '', 'b/3.js': '', 'b/4.js': '' });
  assert.match((await done(at)).out, /b\/1\.js, b\/2\.js, b\/3\.js and 1 more/);
  // Not done still wins, and a folder without changes points to the top.
  write({ 'a/package.json': pkg(FAIL) });
  assert.match((await done(at)).out, /^Not done: the tests fail/);
  git('checkout', '-q', 'a');
  assert.match((await done(at)).out, /^Not done: no finding is gone\nNext: .*b\/1\.js.*top of the repo/);
});

test('tests that fail are not blamed on the fix: the next step names the start commit and a person', async (t) => {
  const { dir, write, git } = repo(t, { 'a.mjs': EVAL, 'package.json': pkg(FAIL) });
  write({ 'a.mjs': FIXED });
  const r = await done(dir);
  assert.equal(r.code, 1, r.out);
  const next = r.out.split('\n').find((l) => l.startsWith('Next: '));
  assert.ok(next.includes(git('rev-parse', '--short=12', 'main')), next);
  assert.match(next, /ask a person/);
});

test('a path that is not there, such as a branch name, is named', async (t) => {
  const { dir } = repo(t, start);
  const r = await done(dir, [], {}, 'nosuch');
  assert.equal(r.code, 2, r.out);
  assert.equal(r.out, 'ringosec: there is no folder nosuch. To name a branch, use --base\n');
});

// The scanner and the advisory lookup have their own tests; stand-ins keep the cases below quick.
const EASY = {
  code: (at, _, only) => ({ ran: true, list: only, unparsed: [], crashes: [], suppressed: 0,
    findings: only.filter((f) => f.endsWith('.js') && readFileSync(join(at, f), 'utf8') === EVAL).map((file) => ({ file, line: 1, rule: 'eval', message: 'eval' })) }),
  dependencies: (at) => ({ ran: true, advisories: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].some((f) => { try { return /1\.0\.0/.test(readFileSync(join(at, f), 'utf8')); } catch { return false; } }) ? [{ package: 'bad', version: '1.0.0', id: 'GHSA-1' }] : [] }),
};
const has = (version) => JSON.stringify({ name: 'bad', version });

test('not done: the lockfile has the fixed version, but the tests would run on another one', async (t) => {
  const { dir, write } = repo(t, { ...start, '.gitignore': 'node_modules\n' });
  const answer = () => check(dir, 'main', EASY);
  write({ 'package-lock.json': lock('2.0.0'), 'node_modules/bad/package.json': has('1.0.0') });
  const old = await answer();
  assert.equal(old.verdict, 'not done', old.why);
  assert.match(old.why, /bad.* 2\.0\.0.* 1\.0\.0/);
  assert.match(old.next, /`npm install`/);
  write({ 'node_modules/bad/package.json': has('2.0.0') });
  assert.equal((await answer()).verdict, 'done');
  rmSync(join(dir, 'node_modules/bad'), { recursive: true });
  const missing = await answer();
  assert.equal(missing.verdict, 'not done', missing.why);
  assert.match(missing.why, /bad.* 2\.0\.0.*not installed/);
  // One for another platform is not there, and that is right.
  const entries = JSON.parse(lock('2.0.0'));
  entries.packages['node_modules/bad'].optional = true;
  write({ 'package-lock.json': JSON.stringify(entries) });
  assert.equal((await answer()).verdict, 'done');
  // The lockfile dropped the package, but it is still there for the tests.
  write({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }), 'node_modules/bad/package.json': has('1.0.0') });
  assert.match((await answer()).why, /bad 1\.0\.0 is still installed/);
});

test('not done: the same with yarn, also for a copy inside another package, and with pnpm', async (t) => {
  const yarn = (v) => `# yarn lockfile v1\n\n\nbad@*:\n  version "${v}"\n  resolved "https://registry.yarnpkg.com/bad/-/bad-${v}.tgz#00"\n`;
  const y = repo(t, { 'package.json': pkg(PASS), 'yarn.lock': yarn('1.0.0'), '.gitignore': 'node_modules\n' });
  y.write({ 'yarn.lock': yarn('2.0.0') });
  assert.equal((await check(y.dir, 'main', EASY)).verdict, 'done', 'without node_modules there is nothing to compare');
  y.write({ 'node_modules/bad/package.json': has('2.0.0'), 'node_modules/@s/other/node_modules/bad/package.json': has('1.0.0') });
  const nested = await check(y.dir, 'main', EASY);
  assert.equal(nested.verdict, 'not done', nested.why);
  assert.match(nested.why, /bad 1\.0\.0 is still installed/);
  assert.match(nested.next, /`yarn install`/);
  y.write({ 'node_modules/@s/other/node_modules/bad/package.json': has('2.0.0') });
  assert.equal((await check(y.dir, 'main', EASY)).verdict, 'done');

  const pnpm = (v) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      bad:\n        specifier: '*'\n        version: ${v}\n\npackages:\n\n  bad@${v}:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  bad@${v}: {}\n`;
  const p = repo(t, { 'package.json': pkg(PASS), 'pnpm-lock.yaml': pnpm('1.0.0'), '.gitignore': 'node_modules\n' });
  p.write({ 'pnpm-lock.yaml': pnpm('2.0.0'), 'node_modules/.pnpm/lock.yaml': pnpm('1.0.0') });
  const stale = await check(p.dir, 'main', EASY);
  assert.equal(stale.verdict, 'not done', stale.why);
  assert.match(stale.next, /`pnpm install`/);
  p.write({ 'node_modules/.pnpm/lock.yaml': pnpm('2.0.0') });
  assert.equal((await check(p.dir, 'main', EASY)).verdict, 'done');
});

test('needs a person: npm test leaves out the tests of the workspace that changed', async (t) => {
  const root = (script, more) => JSON.stringify({ name: 'x', workspaces: ['packages/*'], scripts: { test: script, ...more } });
  const answer = async (script, { more, member = PASS, ...options } = {}) => {
    const { dir, write } = repo(t, { 'package.json': root(script, more), 'packages/a/package.json': JSON.stringify({ name: '@x/a', ...(member && { scripts: { test: member } }) }), 'packages/a/b.js': EVAL, 'packages/b/package.json': '{"name":"@x/b"}' });
    write({ 'packages/a/b.js': FIXED });
    return check(dir, 'main', { ...EASY, ...options });
  };
  // Each script ends well without a tool installed: the check reads it, and `true ||` keeps it from running.
  for (const script of [PASS, 'true || node --test root.test.mjs', 'true || eslint packages/a && true', 'true || npm test -w packages/b', 'true || turbo run test --filter=@x/b', "true || node --test 'test/**/*.mjs'"]) {
    const r = await answer(script);
    assert.equal(r.verdict, 'needs a person', `${script}: ${r.why}`);
    assert.match(r.why, /packages\/a/);
    assert.match(r.why, /--test "npm test && npm test -w packages\/a"/);
  }
  for (const script of ['npm test --workspaces --if-present', 'true || npm test -w @x/a', 'true || turbo run test', 'true || pnpm -r test', 'true || vitest run --coverage', "true || node --test 'packages/*/*.test.mjs'", 'cd packages/a && npm test']) {
    const r = await answer(script);
    assert.equal(r.verdict, 'done', `${script}: ${r.why}`);
  }
  assert.equal((await answer('npm run test:all', { more: { 'test:all': 'npm test --workspaces --if-present' } })).verdict, 'done');
  assert.equal((await answer(PASS, { member: '' })).verdict, 'done', 'a workspace without tests of its own');
  assert.equal((await answer(PASS, { test: PASS })).verdict, 'done', '--test is trusted');
});
