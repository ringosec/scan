// The built hook against the real OSV and npm registry. Only the hook runs: nothing is installed.
// Not part of `npm test`: node --test --test-timeout=60000 test/hook-live.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLockfile } from '../src/advisories.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const hook = fileURLToPath(new URL('../plugin/dist/hook.mjs', import.meta.url));
const { RINGOSEC_OSV_URL, RINGOSEC_REGISTRY_URL, ...env } = process.env; // never a stub

async function check(t, command) {
  const started = performance.now();
  const child = spawn(process.execPath, [hook], { env });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000); // the timeout in hooks.json
  try {
    child.stdin.end(JSON.stringify({ tool_input: { command }, cwd: root }));
    const code = await new Promise((done, fail) => child.on('error', fail).on('close', done));
    t.diagnostic(`${command}: ${Math.round(performance.now() - started)} ms${stdout && ` ${stdout}`}`);
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(stdout, /"deny"|not (fully )?checked/);
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
  }
}

for (const name of ['express', 'lodash', 'react', 'typescript', 'zod', 'vite', 'eslint', '@types/node', 'esbuild', 'sharp', 'ua-parser-js']) {
  test(name, (t) => check(t, `npm i ${name}`));
}

test('npm ci on this lockfile, within the 8 s deadline', (t) => {
  t.diagnostic(`lockfile entries: ${readLockfile(root).packages.length}`);
  return check(t, 'npm ci');
});
