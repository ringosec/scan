// The built Cursor hook, set up exactly as plugin/README.md says, on a copy outside the repo. A stub, not a real Cursor.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANTED, startStub } from './stub.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'ringosec-cursor-'));
after(() => rmSync(home, { recursive: true, force: true }));

const readme = readFileSync(join(root, 'plugin', 'README.md'), 'utf8');
const config = JSON.parse(readme.match(/```json\n(\{[^`]*beforeShellExecution[^`]*)```/)?.[1] ?? 'null');

const malware = { id: 'MAL-0000-0', name: PLANTED, versions: ['1.0.0'] };
const packages = { [PLANTED]: { versions: { '1.0.0': {} } }, good: { versions: { '1.0.0': {} } } };

// Runs the hook the way Cursor does: the README's command, from the folder that holds hooks.json.
async function run(stdin, changes = {}) {
  assert.ok(config, 'plugin/README.md has no Cursor config');
  cpSync(join(root, 'plugin', 'dist', 'cursor.mjs'), join(home, 'ringosec.mjs'));
  const [hook] = config.hooks.beforeShellExecution;
  const stub = await startStub({ packages, vulns: [malware], ...changes });
  const child = spawn(hook.command, { shell: true, cwd: home, env: { ...process.env, RINGOSEC_OSV_URL: stub.url, RINGOSEC_REGISTRY_URL: stub.url } });
  try {
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.end(typeof stdin === 'string' ? stdin : JSON.stringify({ hook_event_name: 'beforeShellExecution', sandbox: false, ...stdin }));
    const code = await new Promise((done, fail) => child.on('error', fail).on('close', done));
    assert.equal(code, 0, stderr);
    return { out: stdout ? JSON.parse(stdout) : null, asked: stub.asked };
  } finally {
    child.kill('SIGKILL');
    await stub.close();
  }
}

const refused = (out) => {
  assert.deepEqual(Object.keys(out).sort(), ['agent_message', 'permission', 'user_message']);
  assert.equal(out.permission, 'deny');
  assert.match(out.user_message, new RegExp(`${PLANTED}@1\\.0\\.0 is reported as malicious`));
  assert.equal(out.agent_message, out.user_message);
};
const warned = (out, pattern) => {
  assert.equal(out.permission, 'allow');
  assert.match(out.user_message, pattern);
  assert.equal(out.agent_message, out.user_message);
};

test('a malicious package is refused', async () => refused((await run({ command: `npm i ${PLANTED}`, cwd: home })).out));

test('a malicious package in the lockfile of the command folder is refused', async () => {
  const cwd = mkdtempSync(join(home, 'project-'));
  writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, [`node_modules/${PLANTED}`]: { version: '1.0.0' } } }));
  refused((await run({ command: 'npm ci', cwd })).out);
  // The hook itself runs from another folder, so an empty cwd must fall back to the workspace.
  refused((await run({ command: 'npm ci', cwd: '', workspace_roots: [cwd] })).out);
});

test('a good package gets no answer, so the hook approves nothing', async () => {
  assert.equal((await run({ command: 'npm i good', cwd: home })).out, null);
});

test('another command gets no answer and sends nothing', async () => {
  assert.deepEqual(await run({ command: 'ls', cwd: home }), { out: null, asked: [] });
});

test('OSV down: allowed, with "not checked"', async () => {
  warned((await run({ command: 'npm i good', cwd: home }, { fail: { osv: 503 } })).out, /not checked: good@1\.0\.0 \(OSV did not answer\)/);
});

test('unreadable input: allowed, with "not checked"', async () => {
  for (const stdin of ['not json {', '', 'null', '{}']) {
    warned((await run(stdin)).out, /^Ringo Security: not checked: the hook failed$/);
  }
});

test('an update without names: allowed, with "not checked"', async () => {
  warned((await run({ command: 'npm update', cwd: home })).out, /not checked: an update without package names/);
});
