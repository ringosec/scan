// The pull request workflow in docs/commands.md: its shell step, run as GitHub runs it, in a temporary git repo.
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { startStub, PLANTED } from './stub.mjs';

const workflow = readFileSync('docs/commands.md', 'utf8').split('```yaml\n').slice(1).map((b) => b.split('\n```')[0]).find((b) => b.includes('ringosec new'));
const lock = (deps) => JSON.stringify({
  lockfileVersion: 3,
  packages: { '': { dependencies: deps }, ...Object.fromEntries(Object.entries(deps).map(([n, version]) => [`node_modules/${n}`, { version }])) },
});
let stub, tmp, repo, summary;
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
const branch = (deps) => writeFileSync(join(repo, 'package-lock.json'), lock(deps));

before(async () => {
  stub = await startStub({
    packages: { fine: { versions: { '1.0.0': {} } }, [PLANTED]: { versions: { '1.0.0': {} } } },
    vulns: [{ id: 'MAL-0000-0', name: PLANTED, versions: 'all' }],
  });
  tmp = mkdtempSync(join(tmpdir(), 'ringosec-readme-'));
  repo = join(tmp, 'repo'); summary = join(tmp, 'summary.md');
  mkdirSync(join(tmp, 'bin'));
  writeFileSync(join(tmp, 'bin/ringosec'), `#!/bin/sh\nexec "${process.execPath}" "${resolve('src/cli.mjs')}" "$@"\n`);
  chmodSync(join(tmp, 'bin/ringosec'), 0o755);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  branch({ old: '1.0.0' });
  git('add', '.'); git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
});
after(() => { stub?.close(); rmSync(tmp, { recursive: true, force: true }); });
beforeEach(() => rmSync(summary, { force: true }));

function step(env = {}) {
  assert.ok(workflow, 'docs/commands.md has no workflow that runs `ringosec new`');
  const lines = workflow.split('\n');
  const at = lines.findIndex((l) => /^\s*(- )?run: \|$/.test(l));
  assert.notEqual(at, -1, 'no multi-line shell step');
  const indent = lines[at + 1].match(/^ */)[0].length;
  const body = [];
  for (const l of lines.slice(at + 1)) { if (l && l.match(/^ */)[0].length < indent) break; body.push(l.slice(indent)); }
  return new Promise((done) => execFile('bash', ['-e', '-c', body.join('\n')], {
    cwd: repo, timeout: 60_000,
    env: { ...process.env, PATH: `${join(tmp, 'bin')}:${process.env.PATH}`, GITHUB_BASE_REF: 'main', GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: tmp, RINGOSEC_OSV_URL: stub.url, RINGOSEC_NPM_URL: stub.url, ...env },
  }, (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr })));
}
const written = () => (existsSync(summary) ? readFileSync(summary, 'utf8') : '');

test('a new package is in the job summary', async () => {
  branch({ old: '1.0.0', fine: '1.0.0' });
  const { status, stderr } = await step();
  assert.equal(status, 0, stderr);
  assert.match(written(), /1 new package[\s\S]*fine@1\.0\.0/);
});

test('a new package with an advisory is in the summary and does not fail the job', async () => {
  branch({ old: '1.0.0', [PLANTED]: '1.0.0' });
  const { status, stderr } = await step();
  assert.equal(status, 0, stderr);
  assert.match(written(), /MAL-0000-0/);
});

test('no new package writes nothing, also when one was upgraded', async () => {
  branch({ old: '2.0.0' });
  const { status, stderr } = await step();
  assert.equal(status, 0, stderr);
  assert.equal(written(), '');
});

test('a check that could not run fails the job', async () => {
  branch({ old: '1.0.0', fine: '1.0.0' });
  assert.equal((await step({ GITHUB_BASE_REF: 'missing' })).status, 1);
  assert.equal((await step({ RINGOSEC_OSV_URL: 'http://127.0.0.1:1' })).status, 1);
  assert.equal(written(), '');
});

test('what was found is in the log and the summary, also when the job fails because a package age was not read', async () => {
  branch({ old: '1.0.0', [PLANTED]: '1.0.0' });
  const { status, stdout, stderr } = await step({ RINGOSEC_NPM_URL: 'http://127.0.0.1:1' });
  assert.equal(status, 1);
  assert.match(stderr, /Age not checked/);
  assert.match(stdout, /MAL-0000-0/);
  assert.match(written(), /MAL-0000-0/);
});

test('the workflow can only read, has the full history, and pins every action to a commit', () => {
  assert.ok(workflow, 'docs/commands.md has no workflow that runs `ringosec new`');
  assert.match(workflow, /^permissions: \{ contents: read \}$/m);
  assert.doesNotMatch(workflow, /write|pull_request_target|secrets/);
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /persist-credentials: false/);
  for (const [, ref] of workflow.matchAll(/uses: \S+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/);
  assert.match(workflow, /github:ringosec\/scan#[0-9a-f]{40}\"/);
});

test('the weekly fix example pins the same commit as ringosec init', () => {
  const init = readFileSync(new URL('../src/init.mjs', import.meta.url), 'utf8').match(/RINGO = '([0-9a-f]{40})'/)[1];
  const readme = readFileSync(new URL('../docs/weekly-fix.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(`ringosec/scan/.github/workflows/fix.yml@${init}`));
  assert.ok(!readme.includes('<full commit sha>'));
});

test('every install line allows the git install that npm 12 refuses by default', () => {
  const lines = ['README.md', 'docs/commands.md', 'docs/weekly-fix.md', 'src/init.mjs'].filter((f) => existsSync(f))
    .flatMap((f) => readFileSync(f, 'utf8').split('\n').filter((l) => /npm (install|i) -g /.test(l)).map((l) => `${f}: ${l.trim()}`));
  assert.ok(lines.length >= 8, `only ${lines.length} install lines found`);
  assert.deepEqual(lines.filter((l) => !/npm install -g --allow-git=all /.test(l)), []);
});
