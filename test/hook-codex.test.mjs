// The built hook, set up for Codex exactly as plugin/README.md says, on a copy outside the repo. A stub, not a real Codex.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANTED, startStub } from './stub.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'ringosec codex-'));
after(() => rmSync(home, { recursive: true, force: true }));
const project = join(home, 'project');
mkdirSync(join(home, '.codex'));
mkdirSync(project);
cpSync(join(root, 'plugin', 'dist', 'hook.mjs'), join(home, '.codex', 'ringosec.mjs'));

const readme = readFileSync(join(root, 'plugin', 'README.md'), 'utf8');
const section = readme.split(/^## /m).find((part) => part.startsWith('Codex\n')) ?? '';
const config = JSON.parse(section.match(/```json\n([^`]*)```/)?.[1] ?? 'null');

const malware = { id: 'MAL-0000-0', name: PLANTED, versions: ['1.0.0'] };
const packages = { [PLANTED]: { versions: { '1.0.0': {} } }, good: { versions: { '1.0.0': {} } } };

// Runs the README's command from the project folder, with the fields Codex documents.
async function run(command, changes = {}) {
  assert.ok(config, 'plugin/README.md has no Codex config');
  const [{ matcher, hooks: [hook] }] = config.hooks.PreToolUse;
  assert.match('Bash', new RegExp(matcher));
  const stub = await startStub({ packages, vulns: [malware], ...changes });
  const child = spawn(hook.command, { shell: true, cwd: project, env: { ...process.env, HOME: home, RINGOSEC_OSV_URL: stub.url, RINGOSEC_REGISTRY_URL: stub.url } });
  try {
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.end(JSON.stringify({
      session_id: 's', transcript_path: null, cwd: project, hook_event_name: 'PreToolUse', model: 'm', turn_id: 't',
      permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'u', tool_input: { command },
    }));
    const code = await new Promise((done, fail) => child.on('error', fail).on('close', done));
    assert.equal(code, 0, stderr);
    return { out: stdout ? JSON.parse(stdout) : null, asked: stub.asked };
  } finally {
    child.kill('SIGKILL');
    await stub.close();
  }
}

const refused = (out) => {
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  const { hookEventName, permissionDecision, permissionDecisionReason } = out.hookSpecificOutput;
  assert.deepEqual([hookEventName, permissionDecision], ['PreToolUse', 'deny']);
  assert.match(permissionDecisionReason, new RegExp(`${PLANTED}@1\\.0\\.0 is reported as malicious`));
};

test('a malicious package is refused', async () => refused((await run(`npm i ${PLANTED}`)).out));

test('a malicious package in the lockfile is refused', async () => {
  const lock = join(project, 'package-lock.json');
  writeFileSync(lock, JSON.stringify({ lockfileVersion: 3, packages: { '': {}, [`node_modules/${PLANTED}`]: { version: '1.0.0' } } }));
  try { refused((await run('npm ci')).out); } finally { rmSync(lock); }
});

test('a good package gets no answer, so the hook approves nothing', async () => {
  assert.equal((await run('npm i good')).out, null);
});

test('another command gets no answer and sends nothing', async () => {
  assert.deepEqual(await run('ls'), { out: null, asked: [] });
});

test('OSV down: the command is not refused, and the agent is told "not checked"', async () => {
  const { out } = await run('npm i good', { fail: { osv: 503 } });
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /not checked: good@1\.0\.0 \(OSV did not answer\)/);
});
