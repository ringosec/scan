// "Check it yourself" lists the files the tested set really changes, so a workspace upgrade is not hidden.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prBody } from '../src/fix/body.mjs';

const INDEX = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const GITLAB = fileURLToPath(new URL('../src/fix/gitlab.mjs', import.meta.url));
const upgrade = (name) => ({ name, from: ['1.0.0'], before: ['1.0.0'], to: '1.0.1', verdict: 'unsure', why: 'no reachability verdict', severity: 'HIGH',
  advisories: [{ id: 'GHSA-a', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'unsure', why: 'no reachability verdict' }] });
const commandsOf = (text) => /## Check it yourself\n(`{3,})sh\n([\s\S]*?)\n\1\n/.exec(text)[2];
const diffLine = (files, folder) => commandsOf(prBody({ upgrades: [upgrade('a')], listed: [], warnings: [] },
  { command: 'true', baseSha: 'b'.repeat(40), files, folder }).body).split('\n').at(-1);

let dir, server, api;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ringosec-check-files-'));
  // The two GitLab calls a dry run of `open` makes: the test job and its result.
  server = createServer((req, res) => res.end(req.url.includes('/artifacts/')
    ? 'result=green\nindex=0\nbase-exit=0\nexit=0\n'
    : JSON.stringify([{ id: 5, name: 'ringosec-try', status: 'success' }])));
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  api = `http://127.0.0.1:${server.address().port}/api/v4`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

// A clone whose origin holds `branch`, on which every path of `changed` differs from the base commit.
function plant(name, changed, branch) {
  const work = join(dir, name);
  const put = (version) => {
    for (const file of changed) {
      mkdirSync(dirname(join(work, file)), { recursive: true });
      writeFileSync(join(work, file), `{"version":"${version}"}\n`);
    }
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', version);
  };
  mkdirSync(work);
  git(work, 'init', '-q');
  put('1.0.0');
  const baseSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-qb', branch);
  put('1.0.1');
  git(work, 'checkout', '-q', baseSha);
  git(work, 'remote', 'add', 'origin', work);
  return { work, baseSha };
}

// The plan job's file, and what running its printed commands in a clone shows as changed.
function planFile(name, group, leaveOneOut = []) {
  const text = JSON.stringify({ upgrades: [upgrade('a'), upgrade('b')], listed: [], warnings: [], group, leaveOneOut });
  const at = join(dir, `${name}-job`, 'ringosec-plan');
  mkdirSync(at, { recursive: true });
  const sha256 = createHash('sha256').update(text).digest('hex');
  writeFileSync(join(at, 'plan.json'), text);
  writeFileSync(join(at, 'plan.sha256'), sha256);
  return { file: join(at, 'plan.json'), sha256 };
}
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.1' }, 'node_modules/b': { version: '1.0.1' } } });
const contents = (files) => Object.fromEntries(files.map((f) => [f, f.endsWith('package-lock.json') ? LOCK : '{}']));
const shown = (commands, work) => execFileSync('sh', ['-ec', commands], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  .split('\n').filter((l) => l.startsWith('diff --git ')).map((l) => /^diff --git a\/(.*) b\//.exec(l)[1]).sort();

const WORKSPACES = ['package-lock.json', 'packages/a/package.json', 'packages/my app/package.json'];
const CASES = [
  ['root', WORKSPACES, 0, WORKSPACES],
  ['subfolder', WORKSPACES.map((f) => `web/${f}`), 0, WORKSPACES.map((f) => `web/${f}`)],
  // Only the set that was tested, not the whole group.
  ['left-out', WORKSPACES, 1, ['package-lock.json', 'packages/my app/package.json']],
];
for (const [name, group, index, tested] of CASES) {
  test(`GitHub: the printed command lists every changed file: ${name}`, () => {
    const { file, sha256 } = planFile(`gh-${name}`, contents(group), [{ without: 'a', includes: ['b'], files: contents(tested) }]);
    const branch = /git fetch origin (\S+)/;
    const out = execFileSync(process.execPath, [INDEX], { cwd: dir, encoding: 'utf8', env: {
      PATH: process.env.PATH, RINGOSEC_MODE: 'open', RINGOSEC_PLAN_FILE: file, RINGOSEC_INDEX: String(index), RINGOSEC_DRY_RUN: 'true',
      RINGOSEC_PLAN_SHA256: sha256, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'b'.repeat(40), RINGOSEC_TEST_COMMAND: 'true',
      GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '1', GITHUB_TOKEN: 'not-real',
    } });
    const commands = commandsOf(out);
    const { work, baseSha } = plant(`gh-${name}`, tested, branch.exec(commands)[1]);
    // The test command needs a real install, so only git and cd are run.
    assert.deepEqual(shown(commands.replaceAll('b'.repeat(40), baseSha).replace('npm ci && true', 'true'), work), tested);
  });
}

test('GitLab: the printed command lists every changed file', async () => {
  const group = WORKSPACES.map((f) => `web/${f}`);
  const { file } = planFile('gitlab', contents(group));
  const out = await new Promise((done, fail) => execFile(process.execPath, [GITLAB, 'open'], { cwd: dirname(dirname(file)), timeout: 60_000, env: {
    PATH: process.env.PATH, CI_API_V4_URL: api, CI_PROJECT_ID: '42', CI_PROJECT_URL: 'https://gitlab.example.com/g/r',
    CI_PIPELINE_ID: '9', CI_COMMIT_SHA: 'b'.repeat(40), RINGOSEC_TOKEN: 'not-real', RINGOSEC_TEST_COMMAND: 'true',
  } }, (error, stdout) => (error ? fail(error) : done(stdout))));
  const commands = commandsOf(out);
  const { work, baseSha } = plant('gitlab', group, /git fetch origin (\S+)/.exec(commands)[1]);
  assert.deepEqual(shown(commands.replaceAll('b'.repeat(40), baseSha).replace('npm ci && true', 'true'), work), group);
});

test('a repo with one package.json prints what it did before', () => {
  const before = `git diff ${'b'.repeat(40)} -- package.json package-lock.json`;
  for (const files of [['package.json', 'package-lock.json'], ['package-lock.json'], undefined]) assert.equal(diffLine(files), before);
  assert.equal(diffLine(['web/package-lock.json'], 'web'), before);
});

test('a path with a space or shell text is quoted', () => {
  assert.equal(diffLine(['package-lock.json', 'packages/my app/package.json', "packages/it's $(id)/package.json"]),
    `git diff ${'b'.repeat(40)} -- package-lock.json 'packages/my app/package.json' 'packages/it'\\''s $(id)/package.json'`);
});
