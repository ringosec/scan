// `ringosec init --fix` asks git about the lockfile: a clone has only what is committed. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

// `folder`: where the project is. `ignore`: .gitignore names the lockfile. `track`: the lockfile is in git.
function fix({ folder = '', ignore = false, track = false } = {}) {
  const dir = made[made.push(mkdtempSync(join(tmpdir(), 'init-lock-'))) - 1];
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(join(dir, folder, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
  if (track) git('add', join(folder, 'package-lock.json'));
  if (ignore) writeFileSync(join(dir, '.gitignore'), 'package-lock.json\n');
  const r = spawnSync('node', [CLI, 'init', '--fix', join(dir, folder)], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr, wrote: existsSync(join(dir, '.github/workflows/ringosec-fix.yml')) };
}
const COMMIT = /package-lock\.json is not in git yet\. Commit it too/;

for (const folder of ['', 'app']) {
  const where = folder ? 'in a subfolder' : 'at the top';
  test(`an ignored lockfile ${where}: exit 2, no file, and what to do`, () => {
    const r = fix({ folder, ignore: true });
    assert.equal(r.status, 2, r.out);
    assert.equal(r.wrote, false);
    assert.match(r.out, /git ignores .*package-lock\.json.*No file was written.*\.gitignore.*commit.*ringosec init --fix/s);
    if (folder) assert.match(r.out, /app\/package-lock\.json/);
  });
  test(`an untracked lockfile ${where}: one line more`, () => {
    const r = fix({ folder });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.wrote, true);
    assert.match(r.out, COMMIT);
    assert.ok(r.out.search(COMMIT) < r.out.indexOf('Nothing was committed'));
  });
}

test('a tracked lockfile changes nothing, also when .gitignore names it', () => {
  const plain = fix({ track: true });
  assert.equal(plain.status, 0, plain.out);
  assert.doesNotMatch(plain.out, COMMIT);
  assert.equal(fix({ track: true, ignore: true }).out, plain.out);
});
