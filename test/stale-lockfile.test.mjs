// A project that moved to pnpm or Yarn can still hold its old package-lock.json. The weekly fix is npm only,
// so it must say that instead of updating a file the project no longer uses.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lockDir, weeklyFixReads } from '../src/fix/plan.mjs';

function repo(t, packageManager, ...others) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-stale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = { name: 'app', version: '1.0.0' };
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, packageManager }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }));
  for (const f of others) writeFileSync(join(dir, f), '');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

for (const [packageManager, file] of [['pnpm@10.0.0', 'pnpm-lock.yaml'], ['yarn@4.5.0', 'yarn.lock']]) {
  test(`the weekly fix leaves an old package-lock.json alone when the project uses ${file}`, (t) => {
    const dir = repo(t, packageManager, file);
    assert.throws(() => lockDir(dir, '.'), new RegExp(`npm only for now, and "\\." has a ${file}`));
    assert.equal(weeklyFixReads(dir), false);
  });
}

test('the weekly fix still reads package-lock.json when npm is named, nothing is named, or the named lockfile is missing', (t) => {
  for (const dir of [repo(t, 'npm@11.0.0', 'yarn.lock'), repo(t, undefined, 'yarn.lock'), repo(t, 'pnpm@10.0.0')]) {
    assert.equal(weeklyFixReads(dir), true);
  }
});
