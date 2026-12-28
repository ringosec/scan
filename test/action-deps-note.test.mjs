// The Action checks code only. Next to a lockfile it must say so, or a green run reads as "dependencies are fine".
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const GOOD = { 'a.js': 'export const a = 1;\n' };
const BAD = { 'a.js': 'export const run = (input) => eval(input);\n' };
const NPM = { 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{},"node_modules/lodash":{"version":"4.17.20"}}}' };
const FIX = { '.github/workflows/fix.yml': 'jobs:\n  fix:\n    uses: ringosec/scan/.github/workflows/fix.yml@v1\n' };
const NOTE = /code only.*dependencies were not checked.*`ringosec scan`/;
// Any connection ends the process with its own exit code.
const OFFLINE = "import net from 'node:net'; net.Socket.prototype.connect = () => process.exit(99);\n";

function action(files, failOn = 'none', path = '.') {
  const base = mkdtempSync(join(tmpdir(), 'deps-note-'));
  try {
    const dir = join(base, 'repo');
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const [summary, output, offline] = ['summary.md', 'output', 'offline.mjs'].map((f) => join(base, f));
    writeFileSync(offline, OFFLINE);
    const { RINGOSEC_MODE, ...rest } = process.env;
    const env = { ...rest, GITHUB_WORKSPACE: dir, INPUT_PATH: path, 'INPUT_FAIL-ON': failOn, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    const r = spawnSync('node', ['--import', pathToFileURL(offline).href, resolve('src/index.mjs')], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 });
    return {
      status: r.status,
      last: r.stdout.trimEnd().split('\n').at(-1),
      summary: existsSync(summary) ? readFileSync(summary, 'utf8') : null,
      findings: readFileSync(output, 'utf8').match(/^findings=(\d+)$/m)[1],
    };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('a lockfile and 0 findings: the log and the summary say dependencies were not checked', () => {
  const r = action({ ...GOOD, ...NPM });
  assert.equal(r.status, 0);
  assert.equal(r.findings, '0');
  for (const text of [r.last, r.summary]) {
    assert.match(text, NOTE);
    assert.match(text, /`ringosec init --fix`/);
    assert.doesNotMatch(text, /lodash/, 'the Action does not know if there are advisories');
  }
  assert.match(r.summary, /0 findings/);
  assert.doesNotMatch(r.summary, /\| Rule/, 'no empty table');
});

test('a lockfile and 1 finding: the same note, and fail-on still fails', () => {
  const r = action({ ...BAD, ...NPM }, 'finding');
  assert.equal(r.status, 1);
  assert.equal(r.findings, '1');
  assert.match(r.last, NOTE);
  assert.match(r.summary, NOTE);
  assert.equal(r.summary.match(/`ringosec init --fix`/g).length, 1);
});

test('no lockfile: nothing new', () => {
  const r = action(GOOD);
  assert.match(r.last, /^ringosec: 0 finding\(s\) in 1 file\(s\)/);
  assert.equal(r.summary, null);
  assert.doesNotMatch(action(BAD).summary, NOTE);
});

test('init --fix is named only when it would help', () => {
  const lone = { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" };
  for (const files of [{ ...NPM, ...FIX }, lone]) {
    const r = action({ ...GOOD, ...files });
    assert.match(r.last, NOTE);
    assert.doesNotMatch(r.last + r.summary, /init --fix/);
  }
});

const LOCK = NPM['package-lock.json'];
const PNPM = "lockfileVersion: '9.0'\n";
const TODAY = 'This is for your code only: your dependencies were not checked for known advisories. Run `ringosec scan` to check them. `ringosec init --fix` sets up a weekly pull request for dependency upgrades.';

test('a root lockfile keeps the same text, with or without one in a subfolder', () => {
  for (const more of [{}, { 'web/package-lock.json': LOCK }]) {
    const r = action({ ...GOOD, ...NPM, ...more });
    assert.equal(r.last, TODAY);
    assert.equal(r.summary, `### ringosec: 0 findings\n\n${TODAY}\n`);
  }
});

test('one lockfile in a subfolder: the folder is named, with the commands for it', () => {
  const r = action({ ...GOOD, 'web/package-lock.json': LOCK });
  assert.equal(r.status, 0);
  for (const text of [r.last, r.summary]) {
    assert.match(text, /code only.*dependencies were not checked/);
    assert.match(text, /Lockfiles are in `?web`?\./);
    assert.match(text, /`ringosec scan <folder>`/);
    assert.match(text, /`ringosec init --fix web`/);
  }
});

test('two subfolders: both named; the weekly fix only for the one it can read', () => {
  const r = action({ ...GOOD, 'web/package-lock.json': LOCK, 'apps/api/pnpm-lock.yaml': PNPM });
  for (const text of [r.last, r.summary]) {
    assert.match(text, /Lockfiles are in `?apps\/api`?, `?web`?\./);
    assert.match(text, /`ringosec init --fix web`/);
    assert.doesNotMatch(text, /init --fix apps/);
  }
});

test('a subfolder lockfile with the weekly fix already set up: no offer', () => {
  const r = action({ ...GOOD, ...FIX, 'web/package-lock.json': LOCK });
  assert.match(r.last, /Lockfiles are in web\./);
  assert.doesNotMatch(r.last + r.summary, /init --fix/);
});

test('no lockfile in any folder, or only an installed one: silent', () => {
  const r = action({ 'web/a.js': GOOD['a.js'], 'web/node_modules/x/package-lock.json': LOCK });
  assert.match(r.last, /^ringosec: 0 finding\(s\) in 1 file\(s\)/);
  assert.equal(r.summary, null);
});

test('a lockfile `ringosec scan` cannot read is not silent, and no command is promised', () => {
  for (const name of ['bun.lock', 'bun.lockb', 'npm-shrinkwrap.json']) {
    const r = action({ ...GOOD, [name]: LOCK });
    for (const text of [r.last, r.summary]) {
      assert.ok(text.includes(`dependencies were not checked for known advisories. \`ringosec scan\` cannot read ${name}.`), text);
      assert.doesNotMatch(text, /Run `ringosec scan|init --fix/);
    }
    const sub = action({ ...GOOD, [`web/${name}`]: LOCK });
    assert.match(sub.last, /Lockfiles are in web\. `ringosec scan` cannot read the lockfile in web\./);
    assert.doesNotMatch(sub.last + sub.summary, /scan <folder>|init --fix/);
  }
});

test('a folder name from the repo stays text', () => {
  const r = action({ ...GOOD, 'a|b `c`/package-lock.json': LOCK });
  assert.match(r.summary, /Lockfiles are in ``a¦b `c```|Lockfiles are in `` a¦b `c` ``/);
  assert.match(r.last, /`ringosec init --fix 'a\|b `c`'`/);
});

test('a scan of one folder names that folder in its commands', () => {
  const named = 'This is for your code only: your dependencies were not checked for known advisories. Run `ringosec scan web` to check them. `ringosec init --fix web` sets up a weekly pull request for dependency upgrades.';
  for (const top of [{}, NPM]) {
    for (const path of ['web', './web/']) {
      const r = action({ ...top, 'web/a.js': GOOD['a.js'], 'web/package-lock.json': LOCK }, 'none', path);
      assert.equal(r.status, 0);
      assert.equal(r.last, named);
      assert.equal(r.summary, `### ringosec: 0 findings\n\n${named}\n`);
    }
  }
});

test('a scanned folder the weekly fix cannot read, or with the weekly fix set up: no offer', () => {
  for (const files of [{ ...NPM, 'web/pnpm-lock.yaml': PNPM }, { ...FIX, 'web/package-lock.json': LOCK }]) {
    const r = action({ ...files, 'web/a.js': GOOD['a.js'] }, 'none', 'web');
    assert.match(r.last, /`ringosec scan web`/);
    assert.doesNotMatch(r.last + r.summary, /init --fix/);
  }
});

test('the name of the scanned folder stays text and one argument', () => {
  const r = action({ '-a `b $(x)/a.js': GOOD['a.js'], '-a `b $(x)/package-lock.json': LOCK }, 'none', '-a `b $(x)');
  assert.ok(r.last.includes("ringosec init --fix './-a `b $(x)'"), r.last);
  assert.match(r.summary, /(`{2,}) ?ringosec init --fix '\.\/-a `b \$\(x\)' ?\1/);
});

test('a workspace folder whose lockfile is above it: the note, with the commands for the folder that has it', () => {
  const member = { 'package.json': '{"workspaces":["packages/*"]}', 'packages/a/package.json': '{"name":"a"}', 'packages/a/a.js': GOOD['a.js'] };
  const npm = { ...member, 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{"workspaces":["packages/*"]},"packages/a":{"name":"a"},"node_modules/lodash":{"version":"4.17.20"}}}' };
  const pnpm = { ...member, 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/a: {}\n" };
  for (const files of [npm, pnpm]) {
    const r = action(files, 'none', 'packages/a');
    assert.equal(r.status, 0);
    for (const text of [r.last, r.summary]) assert.match(text, NOTE);
  }
  assert.match(action(npm, 'none', 'packages/a').summary, /`ringosec init --fix`/);
  assert.doesNotMatch(action({ ...npm, ...FIX }, 'none', 'packages/a').last, /init --fix/);

  const inApp = Object.fromEntries(Object.entries(pnpm).map(([f, body]) => [`app/${f}`, body]));
  assert.match(action(inApp, 'none', 'app/packages/a').last, /`ringosec scan app`/);
});

test('a folder that the lockfile above it does not cover: silent', () => {
  const r = action({ ...NPM, 'tools/a.js': GOOD['a.js'], 'tools/package.json': '{"name":"tools"}' }, 'none', 'tools');
  assert.match(r.last, /^ringosec: 0 finding\(s\) in 1 file\(s\)/);
  assert.equal(r.summary, null);
});
