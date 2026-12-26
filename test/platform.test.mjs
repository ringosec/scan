// What CI runs on Windows as well as on Ubuntu: the scan, `ringosec init`, `ringosec fix` and the built install hook.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANTED, startStub } from './stub.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(root, 'src', 'cli.mjs');
const { command, args: [hookArg] } = JSON.parse(readFileSync(join(root, 'plugin/hooks/hooks.json'), 'utf8')).hooks.PreToolUse[0].hooks[0];
const temp = mkdtempSync(join(tmpdir(), 'ringosec platform-')); // a space, as in many Windows user names
let stub;
before(async () => {
  stub = await startStub({
    packages: { [PLANTED]: { versions: { '1.0.0': {} } }, good: { versions: { '1.0.0': {} } },
      old: { versions: Object.fromEntries(['1.0.0', '1.0.1'].map((version) => [version, { name: 'old', version, dist: { tarball: 'http://127.0.0.1:9/old.tgz', integrity: `sha512-${'A'.repeat(86)}==` } }])) } },
    vulns: [
      { id: 'MAL-0000-0', name: PLANTED, versions: ['1.0.0'] },
      { id: 'GHSA-test-test-test', name: 'old', versions: ['1.0.0'], summary: 'a known problem', database_specific: { severity: 'HIGH' },
        affected: [{ package: { ecosystem: 'npm', name: 'old' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }] },
    ],
  });
});
after(async () => {
  await stub.close();
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
});

function repo(name, files) {
  const dir = join(temp, name);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

// Not a blocking call: this process also serves the stub.
async function run(program, args, cwd, stdin = '') {
  const child = spawn(program, args, { cwd, timeout: 60_000, env: { ...process.env, RINGOSEC_OSV_URL: stub.url, RINGOSEC_REGISTRY_URL: stub.url } });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.end(stdin);
  const code = await new Promise((done, fail) => { child.on('error', fail).on('close', done); });
  return { code, out, err };
}

const lock = (deps) => JSON.stringify({ lockfileVersion: 3, packages: {
  '': { dependencies: deps }, ...Object.fromEntries(Object.entries(deps).map(([n, version]) => [`node_modules/${n}`, { version }])) } });

test('the scan names the file, with forward slashes, and the package', async () => {
  const dir = repo('scan', { 'package.json': '{"dependencies":{"old":"1.0.0"}}', 'package-lock.json': lock({ old: '1.0.0' }), 'lib/deep/run.js': 'eval(process.argv[2]);\n' });
  const text = await run(process.execPath, [CLI, 'scan'], dir);
  assert.equal(text.code, 1, text.out + text.err);
  assert.match(text.out, /lib\/deep\/run\.js/);
  assert.match(text.out, /\bold\b/);
  const { out, err } = await run(process.execPath, [CLI, 'scan', '--json'], dir);
  const json = JSON.parse(out);
  assert.deepEqual(json.code.findings.map((f) => f.file), ['lib/deep/run.js'], err);
  assert.deepEqual(json.dependencies.advisories.map((a) => `${a.package}@${a.version} ${a.id}`), ['old@1.0.0 GHSA-test-test-test']);
});

test('init writes the workflow into an empty repository', async () => {
  const dir = repo('empty', {});
  const { code, out, err } = await run(process.execPath, [CLI, 'init'], dir);
  assert.equal(code, 0, out + err);
  const file = '.github/workflows/ringosec.yml';
  assert.ok(existsSync(join(dir, file)), out);
  assert.ok(out.includes(file), out);
});

test('fix writes the upgrade to package.json and the lockfile', async () => {
  const dir = repo('fix', { 'package.json': '{"name":"app","version":"1.0.0","dependencies":{"old":"^1.0.0"}}', 'package-lock.json': lock({ old: '1.0.0' }),
    '.npmrc': `registry=${stub.url}\n` });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'start'], { cwd: dir });
  const { code, out, err } = await run(process.execPath, [CLI, 'fix'], dir);
  assert.equal(code, 0, out + err);
  assert.match(out, /old 1\.0\.0 → 1\.0\.1/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages['node_modules/old'].version, '1.0.1');
});

test('the install hook refuses a malicious package, by name and from the lockfile, and lets a good one through', async () => {
  const dir = repo('hook', { 'package.json': '{}', 'package-lock.json': lock({ [PLANTED]: '1.0.0' }) });
  const hook = (typed) => run(command, [hookArg.replace('${CLAUDE_PLUGIN_ROOT}', join(root, 'plugin'))], dir,
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: typed }, cwd: dir }));
  for (const typed of [`npm i ${PLANTED}`, 'npm ci']) {
    const { code, out, err } = await hook(typed);
    assert.equal(code, 0, err);
    assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny', typed);
  }
  assert.deepEqual(await hook('npm i good'), { code: 0, out: '', err: '' });
});
