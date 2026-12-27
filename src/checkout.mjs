// What a checkout leaves out: submodules and LFS files. No dependencies, so try.sh can load it without an install.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The submodules under `dir`: one index entry of mode 160000 each. */
export const submodulesOf = (dir) => execFileSync('git', ['ls-files', '-z', '-s'], { cwd: dir, encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 })
  .split('\0').filter((e) => e.startsWith('160000 ')).map((e) => e.slice(e.indexOf('\t') + 1));

// A pointer has this as its first line. `cached` reads what git holds, not the files as they are on disk.
// git grep exits 1 when nothing matches, so the status is not checked.
const hasPointer = (dir, cached) => /\x001\0/.test(spawnSync('git',
  ['grep', '-z', '-n', ...(cached ? ['--cached'] : []), '-e', '^version https://git-lfs.github.com/spec/v1$'],
  { cwd: dir, encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 }).stdout ?? '');

/** One sentence when the weekly fix would lack files of this repo, else ''. No name from the repo is in it. */
export const notCheckedOut = (dir, cached = false) => (submodulesOf(dir).some((s) => cached || !existsSync(join(dir, s, '.git'))) || hasPointer(dir, cached)
  ? 'The weekly fix checks out no git submodules and no Git LFS files, so tests that need them cannot pass'
  : '');
