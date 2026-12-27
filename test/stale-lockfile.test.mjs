// A project that moved to pnpm or Yarn can still hold its old package-lock.json. The weekly fix is npm only,
// so it must say that instead of updating a file the project no longer uses.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { lockDir, planFix, weeklyFixReads } from '../src/fix/plan.mjs';

const CLI = resolve('src/cli.mjs');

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

test('the weekly fix still reads package-lock.json when npm is named, it is alone, or the named lockfile is missing', (t) => {
  for (const dir of [repo(t, 'npm@11.0.0', 'yarn.lock'), repo(t, 'npm@11.0.0', 'bun.lock'), repo(t), repo(t, 'pnpm@10.0.0')]) {
    assert.equal(weeklyFixReads(dir), true);
  }
});

// Nothing says which one the team installs from: a PR that changes only package-lock.json could leave that one vulnerable.
for (const file of ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock']) {
  test(`package-lock.json next to ${file} and no packageManager: the plan and init --fix refuse, with both ways out`, async (t) => {
    const dir = repo(t, undefined, file);
    const says = new RegExp(`package-lock\\.json and ${file.replace('.', '\\.')}.*delete the old one.*"packageManager"`);
    await assert.rejects(planFix({ repo: dir, lookup: () => assert.fail('nothing is looked up') }), says);
    assert.equal(weeklyFixReads(dir), false);
    const r = spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, says);
    assert.match(r.stdout, /No file was written/);
    assert.equal(r.stdout.trim().split('\n').length, 1, r.stdout);
    assert.ok(!existsSync(join(dir, '.github')));
  });
}

test('a workspace folder is still sent to the root that has two lockfiles', (t) => {
  const dir = repo(t, undefined, 'bun.lock');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', workspaces: ['a'] }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { workspaces: ['a'] }, a: { version: '1.0.0' } } }));
  mkdirSync(join(dir, 'a'));
  writeFileSync(join(dir, 'a/package.json'), '{"name":"a","version":"1.0.0","dependencies":{"b":"1.0.0"}}');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  const r = spawnSync('node', [CLI, 'scan', '.'], { cwd: join(dir, 'a'), encoding: 'utf8', env: { ...process.env, RINGOSEC_OSV_URL: 'http://127.0.0.1:9' } });
  assert.match(r.stdout + r.stderr, /ringosec scan \.\.`/);
});
