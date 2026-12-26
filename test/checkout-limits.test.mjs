// The weekly fix checks out no submodules and no LFS files: a base that fails in such a repo says so.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve('try/try.sh'), CLI = resolve('src/cli.mjs');
const NOTE = 'The weekly fix checks out no git submodules and no Git LFS files, so tests that need them cannot pass';
const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 12\n`;
const TESTS = `no PR: the tests fail on the base commit (exit 3) with Node ${process.version}. Check the test-command input; .nvmrc or .node-version sets the Node version`;
const INSTALL = 'no PR: npm ci fails on the base commit (exit 1). If it needs a token, private packages are not reachable: the test job gets no secrets';

// A git repo in tmp. `fetched` is written over a file after `git add`, as `git lfs pull` would leave it.
function inRepo({ submodule, files = {}, fetched = {} }, use) {
  const dir = mkdtempSync(join(tmpdir(), 'limits-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, timeout: 30_000 });
    const write = (list) => { for (const [name, body] of Object.entries(list)) writeFileSync(join(repo, name), body); };
    git('init', '-q');
    write({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), ...files });
    git('add', '-A');
    if (submodule) {
      git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},secret-lib`);
      mkdirSync(join(repo, 'secret-lib'));
    }
    write(fetched);
    return use(repo, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The reason try.sh gives. `ci` is the exit status of `npm ci`.
function reason(shape, { ci = 0, command = 'exit 3' } = {}) {
  return inRepo(shape, (repo, dir) => {
    const plan = JSON.stringify({ group: {}, leaveOneOut: [] });
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'npm'), `#!/bin/sh\nexit ${ci}\n`);
    chmodSync(join(dir, 'bin', 'npm'), 0o755);
    writeFileSync(join(dir, 'plan.json'), plan);
    const run = spawnSync('bash', [SCRIPT], {
      cwd: repo, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'),
        PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: createHash('sha256').update(plan).digest('hex'),
        TARGET_PATH: '.', TEST_COMMAND: command,
      },
    });
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(join(dir, 'output'), 'utf8').match(/^reason=(.*)$/m)[1];
  });
}

const SUBMODULE = { submodule: true };
const LFS = { files: { 'model.bin': POINTER } };

test('the base fails in a repo with a submodule or an LFS pointer: says why, without names', () => {
  for (const shape of [SUBMODULE, LFS]) {
    assert.equal(reason(shape), `${TESTS}. ${NOTE}`);
    assert.equal(reason(shape, { ci: 1 }), `${INSTALL}. ${NOTE}`);
  }
});

test('the base fails with neither: the same text as before', () => {
  // A file that only quotes a pointer, and an LFS file that was fetched, are no pointers here. A GitLab job can fetch submodules.
  for (const shape of [{}, { files: { 'doc.md': `A pointer:\n${POINTER}` } }, { ...LFS, fetched: { 'model.bin': 'weights' } },
    { ...SUBMODULE, fetched: { 'secret-lib/.git': 'gitdir: x' } }]) {
    assert.equal(reason(shape), TESTS);
    assert.equal(reason(shape, { ci: 1 }), INSTALL);
  }
});

test('the base passes with a submodule and an LFS pointer: nothing is said', () => {
  assert.equal(reason({ ...SUBMODULE, ...LFS }, { command: 'true' }), 'no PR: the plan changes no file');
});

test('init --fix warns and still writes the file', () => {
  const lock = { 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }) };
  for (const [shape, warns] of [
    [SUBMODULE, true],
    [LFS, true],
    // On your machine the LFS file is fetched, but git still holds the pointer, and so does the weekly checkout.
    [{ ...LFS, fetched: { 'model.bin': 'weights' } }, true],
    [{}, false],
  ]) {
    inRepo({ ...shape, files: { ...lock, ...shape.files } }, (repo) => {
      const r = spawnSync('node', [CLI, 'init', '--fix', repo], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(r.stdout.includes(`${NOTE}.\n`), warns, r.stdout);
      assert.doesNotMatch(r.stdout, /secret-lib|model\.bin/);
      assert.ok(existsSync(join(repo, '.github/workflows/ringosec-fix.yml')));
    });
  }
});
