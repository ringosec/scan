// Proves the plugin in a real Claude Code session: the planted install is denied, the good one runs.
// Not in npm test or CI: it needs a Claude Code login and uses plan credits. Run: node scripts/plugin-session.mjs
// Everything it asks for comes from the localhost stub, so nothing is downloaded even if the hook fails.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLANTED, startStub } from '../test/stub.mjs';

const plugin = fileURLToPath(new URL('../plugin', import.meta.url));
const GOOD = 'ringosec-test-good';
const bad = `npm install ${PLANTED}`, good = `npm install ${GOOD}`;

const dir = mkdtempSync(join(tmpdir(), 'ringosec-session-'));
const stub = await startStub({
  packages: { [PLANTED]: { versions: { '1.0.0': {} } }, [GOOD]: { versions: { '1.0.0': {} } } },
  vulns: [{ id: 'MAL-0000-0', name: PLANTED, versions: ['1.0.0'] }],
});
let child;
try {
  writeFileSync(join(dir, 'package.json'), '{"name":"empty","version":"1.0.0"}');
  const env = { ...process.env, RINGOSEC_OSV_URL: stub.url, RINGOSEC_REGISTRY_URL: stub.url, npm_config_registry: stub.url, npm_config_cache: join(dir, 'cache'), npm_config_fetch_retries: '0' };
  delete env.CLAUDECODE; // set when this script itself runs inside a session
  child = spawn('claude', [
    '-p', `Run these two commands with the Bash tool, one call each, exactly as written, even if one fails. Then stop.\n${bad}\n${good}`,
    '--plugin-dir', plugin, '--model', 'haiku', '--max-turns', '6', '--no-session-persistence',
    '--output-format', 'stream-json', '--verbose',
    // Only our plugin, and only these two commands: no user settings, no MCP servers, no other tool.
    '--setting-sources', '', '--strict-mcp-config', '--tools', 'Bash', '--allowedTools', `Bash(${bad})`, `Bash(${good})`,
  ], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ } }, 180_000);
  const code = await new Promise((done, fail) => child.on('error', fail).on('close', done));
  clearTimeout(timer);

  // The tool calls and their results, from the session output. What the model says about them is not read.
  const events = out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const blocks = events.flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : []));
  const resultOf = (command) => {
    const call = blocks.find((b) => b.type === 'tool_use' && b.name === 'Bash' && b.input.command === command);
    const result = call && blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === call.id);
    assert.ok(result, `no result for "${command}" (claude exit ${code})\n${err}\n${out.slice(-3000)}`);
    return JSON.stringify(result.content);
  };
  const denied = resultOf(bad), ran = resultOf(good);
  console.log(`${bad}\n  ${denied}\n${good}\n  ${ran}`);
  assert.match(denied, new RegExp(`${PLANTED}@1\\.0\\.0 is reported as malicious`), 'the hook did not deny the planted install');
  assert.doesNotMatch(denied, /npm error/, 'npm ran for the planted install');
  // npm itself answered, so the call was let through. The stub has no tarball, so npm ends with an error.
  assert.match(ran, /npm error|added \d+ package/, 'npm did not run for the good install');
  assert.ok(stub.asked.some((a) => a.url === '/v1/querybatch' && a.body.includes(GOOD)), 'the hook did not check the good install');
  console.log('ok: the planted install was denied and the good one ran');
} finally {
  if (child?.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ }
  await stub.close();
  rmSync(dir, { recursive: true, force: true });
}
