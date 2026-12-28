// `ringosec init --fix` on a lockfileVersion 1 repo gives the scan's next step. Real git repo in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

test('init --fix with lockfileVersion 1: names the command that rewrites it, writes nothing, exit 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'init-old-lock-'));
  made.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":1}');
  const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', dir], { encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stdout, /run `npm install --package-lock-only` next to package\.json, then `ringosec init --fix` again\./);
  assert.match(r.stdout, /lockfileVersion 1 is not supported.*No file was written/);
  assert.ok(!existsSync(join(dir, '.github')));
});

test('init --fix with a package-lock.json that is not JSON: the same next step, but not without a package.json', () => {
  const run = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'init-broken-lock-'));
    made.push(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', dir], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, /No file was written/);
    assert.ok(!existsSync(join(dir, '.github')));
    return r.stdout;
  };
  const pkg = { 'package.json': '{"scripts":{"test":"node --test"}}' };
  const broken = { 'package-lock.json': '{\n<<<<<<< HEAD\n"lockfileVersion":3\n=======\n"lockfileVersion":3\n>>>>>>> b\n}' };
  const STEP = /run `npm install --package-lock-only` next to package\.json, then `ringosec init --fix` again\./;
  const out = run({ ...pkg, ...broken });
  assert.match(out, /package-lock\.json is not valid JSON/);
  assert.match(out, STEP);
  assert.doesNotMatch(run(broken), /package-lock-only/);
  assert.doesNotMatch(run({ ...pkg, 'pnpm-lock.yaml': 'lockfileVersion: 5' }), /package-lock-only/);
  assert.doesNotMatch(run({ ...pkg, 'yarn.lock': 'zebra' }), /package-lock-only/);
});

test('the docs say init --fix writes the GitHub workflow only and GitLab is set up by hand', () => {
  const readme = readFileSync('docs/commands.md', 'utf8');
  assert.doesNotMatch(readme, /weekly fix runs on GitHub only/);
  assert.match(readme, /`ringosec init --fix` writes the GitHub workflow only\. For GitLab, set it up by hand: see \[GitLab\]\(weekly-fix\.md#gitlab\)\./);
  assert.match(readFileSync('docs/weekly-fix.md', 'utf8'), /Not yet run on a real GitLab project/);
});
