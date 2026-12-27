// The built hook as Claude Code runs it: the command from hooks.json, on a copy of plugin/ outside the repo.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANTED, startStub } from './stub.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'ringosec-e2e-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const pluginRoot = join(temp, 'plugin');
cpSync(join(root, 'plugin'), pluginRoot, { recursive: true });
const [hook] = JSON.parse(readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse[0].hooks;

// Runs a program without blocking this process, which serves the stub. Killed if it outlives `timeout`.
async function run(program, args, { stdin = '', stub, timeout = 12_000 }) {
  const child = spawn(program, args, { env: { ...process.env, RINGOSEC_OSV_URL: stub.url, RINGOSEC_REGISTRY_URL: stub.url } });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  try {
    child.stdin.end(stdin);
    const code = await new Promise((done, fail) => child.on('error', fail).on('close', done));
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
  }
}

const runHook = (stdin, stub) => run(hook.command, hook.args.map((a) => a.replace('${CLAUDE_PLUGIN_ROOT}', pluginRoot)), { stdin, stub });
const hookInput = (command, cwd) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });

function project(locked) {
  const dir = mkdtempSync(join(temp, 'project-'));
  if (locked) {
    const packages = { '': { dependencies: Object.fromEntries(locked.map(([n, v]) => [n, v])) } };
    for (const [name, version] of locked) packages[`node_modules/${name}`] = { version };
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
  }
  return dir;
}

const release = (meta = {}) => ({ versions: { '1.0.0': meta } });
const registry = { [PLANTED]: { versions: { '1.0.0': {}, '1.0.1': {} }, latest: '1.0.0' }, good: release(), cwe506: release(), gone: release() };
const malware = { id: 'MAL-0000-0', name: PLANTED, versions: ['1.0.0'] };
const cwe506 = { id: 'GHSA-test-test-test', name: 'cwe506', versions: ['1.0.0'], database_specific: { cwe_ids: ['CWE-506'] } };
const withdrawn = { id: 'MAL-0000-1', name: 'gone', versions: ['1.0.0'], withdrawn: '2026-01-01T00:00:00Z' };

// [title, command, expected, stub changes, lockfile entries]. expected: { deny: name }, { warn: pattern } or null for no output.
const denied = { deny: PLANTED };
const cases = [
  ...['npm i', 'npx', 'pnpm add', 'yarn add', 'yarn workspace web add', 'pnpx', 'bun add', 'cd x && npm i'].map((c) => [c, `${c} ${PLANTED}`, denied]),
  ...['nvm exec 20 npm i', 'fnm exec npm i', 'volta run npm i', 'mise x node@22 -- npm i', 'asdf exec npm i', 'direnv exec . npm i', 'doppler run -- npm i',
    'op run -- npm i', 'dotenv -- npm i', 'corepack yarn@4 add', 'npm.cmd i', 'stdbuf -oL npm i', 'setsid npm i', 'caffeinate npm i', 'watch npm i',
    'claude mcp add x -- npx -y', 'claude mcp add --transport stdio x -- bunx', 'codex mcp add x -- npx -y'].map((c) => [c, `${c} ${PLANTED}`, denied]),
  ...['deno add', 'deno install', 'deno run -A', 'deno x'].map((c) => [c, `${c} npm:${PLANTED}@1.0.0/bin`, denied]),
  ['a deno script', `deno run main.ts npm:${PLANTED}`, null],
  ['npm pkg set', `npm pkg set dependencies.${PLANTED}=1.0.0`, denied],
  ...['bash -c', 'sh -lc'].map((c) => [c, `${c} 'npm i ${PLANTED}'`, denied]),
  ['bash -c echo', `bash -c 'echo npm i ${PLANTED}'`, null],
  ['variables', 'npm i $PKG ${OTHER}', { warn: /^Ringo Security: not checked: a package named through a variable$/ }],
  ['a create package', `npm create ${PLANTED} my-app`, { deny: `create-${PLANTED}` },
    { vulns: [{ ...malware, name: `create-${PLANTED}` }], packages: { [`create-${PLANTED}`]: release() } }],
  ...['npm update', 'npm up', 'pnpm update', 'pnpm up', 'yarn up', 'yarn upgrade', 'bun update'].map((c) => [c, `${c} ${PLANTED}`, denied]),
  ['pnpm up with a tag', `pnpm up ${PLANTED}@latest`, denied],
  ['an update without names', 'npm update', { warn: /^Ringo Security: not checked: an update without package names changes many packages at once$/ }],
  ['a script called update', `npm run update ${PLANTED}`, null],
  ['an alias', `npm i lodash@npm:${PLANTED}`, denied],
  ['a lockfile with npm ci', 'npm ci', denied, {}, [[PLANTED, '1.0.0']]],
  ['CWE-506 and no MAL- id', 'npm i cwe506', { deny: 'cwe506' }],
  ['a MAL- hit whose details fail', `npm i ${PLANTED}`, denied, { vulns: [{ ...malware, fail: 500 }] }],
  ['a MAL- hit whose details hang', `npm i ${PLANTED}`, denied, { vulns: [{ ...malware, fail: 'hang' }] }],
  ['a withdrawn record', 'npm i gone', null],
  ['a bad 1.0.0 while installing 1.0.1', `npm i ${PLANTED}@1.0.1`, null],
  ['an install script', 'npm i scripted', { warn: /runs an install script/ }, { packages: { scripted: release({ hasInstallScript: true }) } }],
  ['a release under 72 hours old', 'npm i fresh', { warn: /less than 72 hours ago/ }, { packages: { fresh: release({ age: 0.5 }) } }],
  ['OSV down', 'npm i good', { warn: /not checked: good@1\.0\.0 \(OSV did not answer\)/ }, { fail: { osv: 503 } }],
  ['registry 500', 'npm i good', { warn: /not checked: good \(registry did not answer\)/ }, { fail: { registry: 500 } }],
  ['a source that hangs', 'npm i good', { warn: /not checked: good@1\.0\.0 \(OSV did not answer\)/ }, { fail: { osv: 'hang' } }],
  ['an echo of an install', `echo "npm i ${PLANTED}"`, null],
  ['a good package', 'npm i good', null],
];

async function check(stdin, stub, expected) {
  const started = Date.now();
  const { code, stdout, stderr } = await runHook(stdin, stub);
  assert.equal(code, 0, stderr);
  assert.ok(Date.now() - started < 10_000, 'the hook did not exit by itself in 10 seconds');
  assert.doesNotMatch(stdout, /allow/);
  if (!expected) return assert.equal(stdout, '');
  const out = JSON.parse(stdout);
  if (expected.deny) {
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, new RegExp(`${expected.deny}@1\\.0\\.0 is reported as malicious`));
  } else {
    assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
    assert.match(out.systemMessage, expected.warn);
    assert.equal(out.hookSpecificOutput.additionalContext, out.systemMessage);
  }
}

for (const [title, command, expected, changes = {}, locked] of cases) {
  test(`${expected?.deny ? 'denied' : 'not denied'}: ${title}`, async () => {
    const stub = await startStub({ vulns: [malware, cwe506, withdrawn], ...changes, packages: { ...registry, ...changes.packages } });
    try {
      await check(hookInput(command, project(locked)), stub, expected);
    } finally {
      await stub.close();
    }
  });
}

test('ls: no output and no request', async () => {
  const stub = await startStub();
  try {
    await check(hookInput('ls', project()), stub, null);
    assert.deepEqual(stub.asked, []);
  } finally {
    await stub.close();
  }
});

test('unreadable input: the command runs, with a warning', async () => {
  const stub = await startStub();
  try {
    for (const stdin of ['not json {', '', 'null', '{}']) {
      await check(stdin, stub, { warn: /^Ringo Security: not checked: the hook failed$/ });
    }
  } finally {
    await stub.close();
  }
});

test('`ringosec scan` and the hook name the same malicious packages for one lockfile', async () => {
  const dir = project([[PLANTED, '1.0.0'], ['cwe506', '1.0.0'], ['good', '1.0.0'], ['gone', '1.0.0']]);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  const stub = await startStub({ packages: registry, vulns: [malware, cwe506, withdrawn] });
  try {
    const cli = await run('node', [join(root, 'src', 'cli.mjs'), 'scan', dir, '--json'], { stub, timeout: 60_000 });
    const scanned = JSON.parse(cli.stdout).dependencies.advisories.filter((a) => a.severity === 'MALWARE').map((a) => `${a.package}@${a.version}`);
    const { stdout } = await runHook(hookInput('npm ci', dir), stub);
    const blocked = [...JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason.matchAll(/^Ringo Security: (\S+) is reported as malicious/gm)].map((m) => m[1]);
    assert.deepEqual(blocked.sort(), scanned.sort());
    assert.deepEqual(blocked, ['cwe506@1.0.0', `${PLANTED}@1.0.0`]);
  } finally {
    await stub.close();
  }
});
