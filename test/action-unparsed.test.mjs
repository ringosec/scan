// The built Action must say when a file was not checked, and keep its exit code.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const action = fileURLToPath(new URL('../dist/index.mjs', import.meta.url));

function run(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-unparsed-'));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    return spawnSync(process.execPath, [action], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { PATH: process.env.PATH, GITHUB_WORKSPACE: dir },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a file that cannot be parsed is warned about, and the exit code stays 0', () => {
  const r = run({ 'broken.js': 'const = ;\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^::warning title=ringosec::1 file\(s\) could not be parsed and were not checked$/m);
});

test('no warning when every file parses', () => {
  const r = run({ 'fine.js': 'export const a = 1;\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /could not be parsed/);
});
