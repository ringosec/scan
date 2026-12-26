// A pnpm project through the whole weekly fix: plan, try/try.sh with the real pnpm CLI, and `open` on a fake
// GitHub. The registry is a fake one on 127.0.0.1 with real tarballs. No internet.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { runFix } from '../src/fix/action.mjs';
import { openFixPr } from '../src/fix/open.mjs';
import { planFix } from '../src/fix/plan.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'pnpm-workflow-'));
const PNPM = execFileSync('pnpm', ['--version'], { cwd: tmp, encoding: 'utf8' }).trim();
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const tarballs = {};
let server, base, repo, out;

before(async () => {
  for (const version of ['1.0.0', '1.0.1']) {
    const dir = join(tmp, version);
    mkdirSync(join(dir, 'package'), { recursive: true });
    writeFileSync(join(dir, 'package/package.json'), JSON.stringify({ name: 'dep', version }));
    execFileSync('tar', ['-czf', 'dep.tgz', 'package'], { cwd: dir });
    tarballs[version] = readFileSync(join(dir, 'dep.tgz'));
  }
  const versions = ['1.0.0'];
  server = createServer((req, res) => {
    const file = /^\/dep\/-\/dep-([\d.]+)\.tgz$/.exec(req.url)?.[1];
    if (file) return res.end(tarballs[file]);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') return res.end('{"results":[{}]}'); // OSV: nothing known about the new version
    if (req.url !== '/dep') { res.statusCode = 404; return res.end('{}'); }
    return res.end(JSON.stringify({
      name: 'dep', 'dist-tags': { latest: versions.at(-1) },
      versions: Object.fromEntries(versions.map((v) => [v, { name: 'dep', version: v, dist: {
        tarball: `${base}/dep/-/dep-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(tarballs[v]).digest('base64')}`,
      } }])),
      time: Object.fromEntries(versions.map((v) => [v, '2026-01-01T00:00:00.000Z'])),
    }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;

  repo = join(tmp, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, '.npmrc'), `registry=${base}/\n`);
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify({
    name: 'app', version: '1.0.0', packageManager: `pnpm@${PNPM}`, scripts: { test: 'node check.cjs' }, dependencies: { dep: '^1.0.0' },
  }, null, 2)}\n`);
  await run('pnpm', ['install', '--lockfile-only', `--store-dir=${join(tmp, 'store')}`, `--cache-dir=${join(tmp, 'cache')}`], { cwd: repo });
  versions.push('1.0.1');
  out = await planFix({
    repo, registry: base, osv: base, now: new Date('2026-06-01T00:00:00Z'), pnpm: true,
    lookup: async () => [{ package: 'dep', version: '1.0.0', id: 'GHSA-1', severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: '' }],
  });
});
after(() => { server?.closeAllConnections(); server?.close(); rmSync(tmp, { recursive: true, force: true }); });

// Every attempt has a new HOME, and here pnpm may be Corepack's: keep the copy it already has.
const COREPACK_HOME = process.env.COREPACK_HOME ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'node/corepack');

// try.sh on the plan. The repo's test sees the version that pnpm really installed.
async function attempt(check, { text, sha256: sha } = out) {
  const dir = mkdtempSync(join(tmp, 'try-'));
  writeFileSync(join(repo, 'check.cjs'), `const v = require('dep/package.json').version; process.exit(${check} ? 0 : 1);`);
  writeFileSync(join(dir, 'plan.json'), text);
  await run('bash', [join(root, 'try/try.sh')], { cwd: repo, timeout: 50_000, env: {
    PATH: process.env.PATH, HOME: dir, COREPACK_HOME, CI: 'true', RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: sha, TARGET_PATH: '.', TEST_COMMAND: 'npm test',
  } });
  return readFileSync(join(dir, 'output'), 'utf8') + readFileSync(join(dir, 'summary'), 'utf8');
}

test('plan, try and open: the PR holds package.json and pnpm-lock.yaml only', async () => {
  assert.ok(out.plan, out.nothing);
  const output = await attempt('["1.0.0", "1.0.1"].includes(v)');
  assert.match(output, /^result=green\nindex=0$/m, output);

  // `open` with the write token, GitHub faked at fetch.
  const BASE = 'b'.repeat(40), NEW = 'c'.repeat(40);
  let commit, pr;
  const fetch = async (url, { method = 'GET', body }) => {
    const path = new URL(url).pathname.replace(/^\/repos\/o\/r/, '');
    const data = body && JSON.parse(body);
    const reply = (value, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status });
    if (path === '/graphql') {
      if (!data.query.includes('createCommitOnBranch')) return reply({ data: { updateRefs: { clientMutationId: null } } });
      commit = data.variables.input;
      return reply({ data: { createCommitOnBranch: { commit: { oid: NEW } } } });
    }
    if (method === 'DELETE') return reply(null, 204);
    if (path === '/pulls' && method === 'POST') { pr = data; return reply({ number: 7, html_url: 'https://github.com/o/r/pull/7' }, 201); }
    if (path === '/pulls') return reply([]);
    if (path === '/git/refs') return reply({}, 201);
    return path === '' ? reply({ node_id: 'R_1' }) : reply({ message: 'Not Found' }, 404);
  };
  const dir = mkdtempSync(join(tmp, 'open-'));
  writeFileSync(join(dir, 'plan.json'), out.text);
  const real = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    await runFix({
      RINGOSEC_MODE: 'open', RINGOSEC_PLAN_FILE: join(dir, 'plan.json'), RINGOSEC_PLAN_SHA256: out.sha256, RINGOSEC_INDEX: '0', RINGOSEC_DRY_RUN: 'false',
      GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: BASE, GITHUB_REF_NAME: 'main', GITHUB_TOKEN: 'not-a-real-token',
    });
    assert.equal(process.exitCode, undefined, 'open failed');
  } finally {
    globalThis.fetch = real;
    process.exitCode = undefined;
  }
  assert.deepEqual(commit.fileChanges.additions.map((f) => f.path).sort(), ['package.json', 'pnpm-lock.yaml']);
  assert.match(pr.body, /pnpm install --frozen-lockfile && npm test/);
  assert.match(pr.body, /git diff b{40} -- package\.json pnpm-lock\.yaml/);
  assert.doesNotMatch(pr.body, /npm ci|package-lock/);
});

test('a test that fails with the upgrade gives no PR', async () => {
  const output = await attempt('v === "1.0.0"');
  assert.match(output, /^result=none$/m, output);
  assert.match(output, /^reason=no PR: the tests fail with every candidate set of upgrades$/m);
});

test('a lockfile that does not match package.json fails the install, and the reason names pnpm', async () => {
  const files = { 'package.json': readFileSync(join(repo, 'package.json'), 'utf8').replace('^1.0.0', '^1.0.1'), 'pnpm-lock.yaml': readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf8') };
  const text = JSON.stringify({ group: files, leaveOneOut: [] });
  const output = await attempt('true', { text, sha256: sha256(text) });
  assert.match(output, /^reason=no PR: pnpm install fails with every candidate set of upgrades$/m, output);
  assert.match(output, /^- .*: pnpm install failed \(exit \d+\)$/m, output);
});

test('try and open refuse a plan that names any other pnpm file', async () => {
  for (const name of ['.npmrc', '.pnpmfile.cjs', 'pnpm-workspace.yaml']) {
    const text = JSON.stringify({ group: { 'pnpm-lock.yaml': 'x', [name]: 'x' }, leaveOneOut: [] });
    await assert.rejects(attempt('true', { text, sha256: sha256(text) }), /unsafe path in the plan/);
    const { result, reason } = await openFixPr({
      planText: text, planSha256: sha256(text), index: '0', repo: 'o/r', base: 'main', baseSha: 'b'.repeat(40), title: 'T', body: 'B', token: 't',
      fetch: () => assert.fail('no API call before the check'),
    });
    assert.equal(result, 'refused');
    assert.match(reason, /unsafe path in the plan/);
  }
});

test('the workflow turns the pnpm planner on', async () => {
  const plan = async (extra) => {
    const dir = mkdtempSync(join(tmp, 'plan-'));
    for (const [file, text] of Object.entries({ 'package.json': readFileSync(join(repo, 'package.json')), 'pnpm-lock.yaml': readFileSync(join(repo, 'pnpm-lock.yaml')), ...extra })) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    const real = globalThis.fetch, log = console.log, lines = [];
    globalThis.fetch = async (url) => new Response(String(url).includes('/pulls') ? '[]' : '{"results":[{}]}');
    console.log = (line) => lines.push(line);
    try {
      await runFix({ RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: join(dir, 'out.json'), GITHUB_WORKSPACE: dir, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 'not-a-real-token' });
    } finally {
      globalThis.fetch = real;
      console.log = log;
      process.exitCode = undefined;
    }
    return lines.join('\n');
  };
  assert.match(await plan({}), /no known advisories in pnpm-lock\.yaml/);
});

// The step that puts the repo's pnpm on PATH, as fix.yml runs it, with a fake npm that records its arguments.
test('fix.yml installs the exact pnpm that packageManager names, outside the checkout', async () => {
  const steps = [...readFileSync(join(root, '.github/workflows/fix.yml'), 'utf8').matchAll(/- name: pnpm\n[^]*?run: \|\n((?: {10}.*\n)+)/g)].map((m) => m[1]);
  assert.equal(steps.length, 2, 'the plan and try jobs');
  assert.equal(steps[0], steps[1]);
  const pnpmStep = async (files) => {
    const dir = mkdtempSync(join(tmp, 'step-'));
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'app'));
    writeFileSync(join(dir, 'bin/npm'), `#!/bin/sh\necho "$PWD $*" >> ${join(dir, 'calls')}\n`, { mode: 0o755 });
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, 'app', file), text);
    writeFileSync(join(dir, 'calls'), '');
    await run('bash', ['-e', '-c', steps[0]], { cwd: dir, env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, TARGET_PATH: 'app', RUNNER_TEMP: join(dir, 'bin') } });
    return readFileSync(join(dir, 'calls'), 'utf8');
  };
  const pkg = (packageManager) => JSON.stringify({ packageManager });
  const call = await pnpmStep({ 'pnpm-lock.yaml': '', 'package.json': pkg('pnpm@10.34.10+sha512.abc') });
  assert.match(call, /\/bin install --global --allow-scripts=pnpm .*--registry=https:\/\/registry\.npmjs\.org pnpm@10\.34\.10\n$/);
  // An npm repo, and a version that is not exact: nothing is installed. The planner says why.
  assert.equal(await pnpmStep({ 'package-lock.json': '', 'pnpm-lock.yaml': '', 'package.json': pkg('pnpm@10.34.10') }), '');
  assert.equal(await pnpmStep({ 'package-lock.json': '', 'package.json': '{}' }), '');
  for (const bad of ['pnpm@latest', 'pnpm@10.0.0 --prefix=/x', 'yarn@4.0.0']) assert.equal(await pnpmStep({ 'pnpm-lock.yaml': '', 'package.json': pkg(bad) }), '');
});
