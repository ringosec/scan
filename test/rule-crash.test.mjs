// The built Action must say when a rule crashed on a file, and keep its exit code.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const action = fileURLToPath(new URL('../dist/index.mjs', import.meta.url));

// No known input crashes a bundled rule, so make one: rules lowercase identifier names.
const boom = `data:text/javascript,const l = String.prototype.toLowerCase;
String.prototype.toLowerCase = function () { if (String(this) === 'boomPassword') throw new Error('boom'); return l.call(this); };`;

function run(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-crash-'));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    return spawnSync(process.execPath, ['--import', boom, action], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { PATH: process.env.PATH, GITHUB_WORKSPACE: dir },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a file that crashes a rule is warned about, and the exit code stays 0', () => {
  const r = run({ 'crash.js': 'const boomPassword = 1;\nexport default boomPassword;\n', 'fine.js': 'export const a = 1;\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^::warning title=ringosec::1 file\(s\) crashed a rule and were not checked$/m);
});

test('no warning when no rule crashes', () => {
  const r = run({ 'fine.js': 'export const a = 1;\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /crashed a rule/);
});
