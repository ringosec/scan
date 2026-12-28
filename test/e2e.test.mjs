// The built Action (dist/index.mjs, so `npm run bundle` first) run as the runner runs it, against one
// local server that plays the npm registry, OSV and the GitHub API. A preloaded fetch stub sends
// api.github.com there and refuses every other address.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.mjs');
const TOKEN = 'sekret-token';
const SHA = 'a'.repeat(40);
const tmp = mkdtempSync(join(tmpdir(), 'ringosec-e2e-'));
const children = new Set();
const api = []; // GitHub calls: { method, url, body }
let server, base, closed, repos = 0;

// name -> versions. `vuln` has a fix on its line, `big` only in a new major, `again` was closed before.
const PACKAGES = { vuln: ['1.0.0', '1.0.1'], big: ['1.0.0', '2.0.0'], again: ['1.0.0', '1.0.1'], evil: ['1.0.0'] };
const FIXED = { vuln: '1.0.1', big: '2.0.0', again: '1.0.1' };

function answer(req, body) {
  const url = new URL(req.url, base);
  if (url.pathname.startsWith('/gh/')) {
    api.push({ method: req.method, url: req.url.slice(3), body });
    const path = url.pathname.slice('/gh/repos/acme/app'.length);
    if (url.pathname === '/gh/graphql') {
      return body.includes('createCommitOnBranch')
        ? { data: { createCommitOnBranch: { commit: { oid: 'b'.repeat(40) } } } }
        : { data: { updateRefs: {} } };
    }
    if (path === '') return { node_id: 'R_1', private: false };
    if (path === '/pulls' && req.method === 'GET') return url.searchParams.get('state') === 'closed' ? closed : [];
    if (path === '/pulls') return { number: 7, html_url: 'https://github.com/acme/app/pull/7' };
    if (path === '/git/refs') return {};
    return null;
  }
  if (url.pathname === '/v1/querybatch') {
    return { results: JSON.parse(body).queries.map(({ package: { name }, version }) => (
      name === 'evil' ? { vulns: [{ id: 'MAL-2026-1' }] } : version === '1.0.0' && FIXED[name] ? { vulns: [{ id: `GHSA-${name}` }] } : {})) };
  }
  if (url.pathname === '/v1/vulns/MAL-2026-1') {
    return { id: 'MAL-2026-1', summary: 'steals tokens', affected: [{ package: { ecosystem: 'npm', name: 'evil' }, versions: ['1.0.0'] }] };
  }
  if (url.pathname.startsWith('/v1/vulns/')) {
    const name = url.pathname.split('GHSA-')[1];
    return {
      id: `GHSA-${name}`,
      summary: '::set-output name=x::pwned\n@someone',
      affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: FIXED[name] }] }] }],
    };
  }
  const name = url.pathname.slice(1);
  if (!PACKAGES[name]) return null;
  return {
    name,
    'dist-tags': { latest: PACKAGES[name].at(-1) },
    versions: Object.fromEntries(PACKAGES[name].map((v) => [v, {
      name, version: v,
      dist: { tarball: `${base}/${name}/-/${name}-${v}.tgz`, integrity: `sha512-${createHash('sha512').update(`${name}@${v}`).digest('base64')}` },
    }])),
    time: Object.fromEntries(PACKAGES[name].map((v) => [v, '2026-01-01T00:00:00.000Z'])),
  };
}

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const value = answer(req, body);
    res.writeHead(value ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value ?? { message: 'Not Found' }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(tmp, 'stub.mjs'), `
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input).replace('https://api.github.com', process.env.E2E_BASE + '/gh');
      if (!url.startsWith(process.env.E2E_BASE + '/')) return Promise.reject(new Error('e2e: blocked ' + url));
      return real(url, init);
    };`);
});

beforeEach(() => {
  api.length = 0;
  closed = [];
});

after(() => {
  for (const child of children) child.kill('SIGKILL');
  server?.closeAllConnections();
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

// A checkout that depends on the given packages at 1.0.0.
function checkout(...names) {
  const dir = join(tmp, `repo${repos++}`);
  mkdirSync(dir);
  const dependencies = Object.fromEntries(names.map((n) => [n, '^1.0.0']));
  const root = { name: 'app', version: '1.0.0', dependencies };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(root, null, 2)}\n`);
  writeFileSync(join(dir, 'package-lock.json'), `${JSON.stringify({
    name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: { '': root, ...Object.fromEntries(names.map((n) => [`node_modules/${n}`, { version: '1.0.0', resolved: `${base}/${n}/-/${n}-1.0.0.tgz` }])) },
  }, null, 2)}\n`);
  writeFileSync(join(dir, '.npmrc'), `registry=${base}/\n`);
  return dir;
}

async function action(dir, env = {}) {
  const run = mkdtempSync(join(tmp, 'run-'));
  const output = join(run, 'output'), summary = join(run, 'summary');
  writeFileSync(output, '');
  writeFileSync(summary, '');
  const done = await new Promise((resolve) => {
    const child = execFile(process.execPath, ['--import', pathToFileURL(join(tmp, 'stub.mjs')).href, dist], {
      cwd: dir,
      timeout: 120_000,
      killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        E2E_BASE: base,
        RINGOSEC_OSV_URL: base,
        GITHUB_WORKSPACE: dir,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REPOSITORY: 'acme/app',
        GITHUB_REPOSITORY_OWNER: 'acme',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '1',
        GITHUB_SHA: SHA,
        GITHUB_REF_NAME: 'trunk',
        ...env,
      },
    }, (error, stdout, stderr) => {
      children.delete(child);
      resolve({ code: error ? error.code ?? error.signal : 0, stdout, stderr });
    });
    children.add(child);
  });
  assert.doesNotMatch(done.stdout + done.stderr, new RegExp(TOKEN));
  return { ...done, output: readFileSync(output, 'utf8'), summary: readFileSync(summary, 'utf8') };
}

const planEnv = (file) => ({ RINGOSEC_MODE: 'plan', RINGOSEC_PLAN_FILE: file, INPUT_PATH: '.', GITHUB_TOKEN: TOKEN });
const openEnv = (file, sha, more) => ({
  RINGOSEC_MODE: 'open', RINGOSEC_PLAN_FILE: file, RINGOSEC_PLAN_SHA256: sha, RINGOSEC_INDEX: '0',
  RINGOSEC_DRY_RUN: 'true', RINGOSEC_TEST_COMMAND: 'npm test', RINGOSEC_NODE: 'v24.0.0',
  RINGOSEC_BASE_EXIT: '0', RINGOSEC_EXIT: '', RINGOSEC_LOG: 'ok\n::add-mask::oops', GITHUB_TOKEN: TOKEN, ...more,
});
const printed = (stdout) => {
  const found = /::stop-commands::(\w+)\n([\s\S]*)\n::\1::\n/.exec(stdout);
  assert.ok(found, stdout);
  assert.doesNotMatch(stdout.replace(found[0], ''), /^\s*::/m);
  return found[2];
};
const writes = () => api.filter((c) => c.method !== 'GET');

test('plan, then open: two dry runs give the same body and write nothing; "false" opens the PR', async () => {
  const pr = (merged_at, marker) => ({ merged_at, head: { repo: { full_name: 'acme/app' } }, body: `<!-- ringosec ${marker} -->` });
  // A merged PR blocks nothing; a closed one blocks its upgrade.
  closed = [pr('2026-01-01T00:00:00Z', 'vuln@1.0.1'), pr(null, 'again@1.0.1')];
  const dir = checkout('vuln', 'big', 'again');
  const file = join(tmp, 'made', 'here', 'plan.json');
  const planned = await action(dir, planEnv(file));
  assert.equal(planned.code, 0, planned.stdout + planned.stderr);
  const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
  assert.equal(planned.output, `plan-sha256=${sha}\n`);
  const plan = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(plan.upgrades.map((u) => u.name), ['vuln']);
  assert.deepEqual(plan.listed.map((u) => [u.name, u.reason]).sort(), [['again', 'closed'], ['big', 'major']]);
  assert.ok(api.some((c) => c.url.includes('state=closed&head=acme%3Aringosec%2Ffix')));

  api.length = 0;
  const first = await action(dir, openEnv(file, sha));
  const second = await action(dir, openEnv(file, sha, { RINGOSEC_DRY_RUN: '' }));
  assert.equal(first.code, 0, first.stdout);
  const body = printed(first.stdout);
  assert.equal(printed(second.stdout), body);
  assert.match(body, /^fix\(deps\): upgrade 1 package with known advisories\n/);
  assert.match(body, /`npm ci && npm test` on Node `v24\.0\.0`\. Base `a{40}`: exit 0\. With these upgrades: exit not recorded\./);
  assert.match(body, /actions\/runs\/1\)/);
  assert.deepEqual(api, []);

  const real = await action(dir, openEnv(file, sha, { RINGOSEC_DRY_RUN: 'false', RINGOSEC_EXIT: '0' }));
  assert.equal(real.code, 0, real.stdout);
  assert.match(real.stdout, /ringosec: opened: .*pull\/7/);
  assert.equal(JSON.parse(writes().find((c) => c.url === '/repos/acme/app/pulls').body).base, 'trunk');
});

test('malware with no fix is one warning, also when other packages get upgrades', async () => {
  const planned = await action(checkout('vuln', 'evil'), planEnv(join(tmp, 'evil.json')));
  assert.equal(planned.code, 0, planned.stdout + planned.stderr);
  assert.match(planned.stdout, /1 upgrade\(s\) to test/);
  const warnings = planned.stdout.split('\n').filter((l) => l.startsWith('::warning'));
  assert.equal(warnings.length, 1, planned.stdout);
  assert.match(warnings[0], /evil@1\.0\.0/);
});

test('a tampered plan or a bad index is refused with no API call', async () => {
  const file = join(tmp, 'tampered.json');
  const text = JSON.stringify({ group: { 'package.json': '{}' }, leaveOneOut: [], upgrades: [], listed: [], warnings: [] });
  writeFileSync(file, `${text} `);
  const sha = createHash('sha256').update(text).digest('hex');
  const bad = await action(tmp, openEnv(file, sha, { RINGOSEC_DRY_RUN: 'false' }));
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /^::error title=ringosec::the plan does not match its sha256$/m);

  writeFileSync(file, text);
  for (const RINGOSEC_INDEX of ['', '1', '-1']) {
    const out = await action(tmp, openEnv(file, sha, { RINGOSEC_INDEX, RINGOSEC_DRY_RUN: 'false' }));
    assert.equal(out.code, 1);
    assert.match(out.stdout, /RINGOSEC_INDEX/);
  }
  assert.deepEqual(api, []);
});

test('nothing to fix: no output, and the summary says why', async () => {
  const none = await action(checkout(), planEnv(join(tmp, 'none.json')));
  assert.equal(none.code, 0, none.stdout);
  assert.equal(none.output, '');
  assert.match(none.summary, /no PR: no known advisories/);

  const major = await action(checkout('big'), planEnv(join(tmp, 'major.json')));
  assert.equal(major.code, 0, major.stdout);
  assert.equal(major.output, '');
  assert.match(major.summary, /no advisory has an upgrade[\s\S]*## Not tested this week\n- `big` `1\.0\.0` → `2\.0\.0`, [A-Z]+: a major version/);
  assert.doesNotMatch(major.summary, /## Test run/);

  closed = [{ number: 12, merged_at: null, head: { repo: { full_name: 'acme/app' } }, body: '<!-- ringosec again@1.0.1 -->' }];
  const held = await action(checkout('again'), planEnv(join(tmp, 'held.json')));
  assert.match(held.summary, /- `again` .* closed without merging: #12\. To get it again, edit the description of #12 and delete `again@1\.0\.1`/);
  assert.deepEqual(writes(), []);
});

test('a package put off in .github/ringosec-not-now.json is in the summary even when a PR opens', async () => {
  closed = [];
  const dir = checkout('vuln', 'again');
  const until = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  mkdirSync(join(dir, '.github'));
  writeFileSync(join(dir, '.github', 'ringosec-not-now.json'), JSON.stringify([{ package: 'again', reason: 'we remove it', until }]));
  const file = join(tmp, 'not-now.json');
  const out = await action(dir, planEnv(file));
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).upgrades.map((u) => u.name), ['vuln']);
  assert.match(out.summary, new RegExp(`- \`again\`.*not now, until \`${until}\`: \`we remove it\``));
});

test('a failure is one escaped error line', async () => {
  const out = await action(tmp, { ...planEnv(join(tmp, 'x.json')), INPUT_PATH: 'a\n::set-output name=x::y' });
  assert.equal(out.code, 1);
  assert.doesNotMatch(out.stdout + out.stderr, /^::set-output/m);
  assert.match(out.stdout, /^::error title=ringosec::/m);
});

test('without RINGOSEC_MODE the Action still scans', async () => {
  const dir = join(tmp, 'scan');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.js'), 'export const run = (req) => eval(req.query.code);\n');
  for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
  const out = await action(dir);
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /ringosec: \d+ finding\(s\) in 1 file\(s\)/);
  assert.match(out.output, /^sarif=.*ringosec\.sarif\nfindings=[1-9]/);
});

test('node24: the Action runtime and the bundle target', () => {
  assert.match(readFileSync(join(dist, '..', '..', 'action.yml'), 'utf8'), /^\s+using: node24$/m);
  assert.match(JSON.parse(readFileSync(join(dist, '..', '..', 'package.json'), 'utf8')).scripts.bundle, /--target=node24 /);
});
