// Shared by the scripts that measure on local checkouts: they plan on a copy and never write in the repo.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const isFile = (path) => existsSync(path) && lstatSync(path).isFile(); // never follow a link out of the repo

/** The manifests and npm lockfile of a checkout, in a new folder under `tmp`, without any login from .npmrc. */
export function copy(repo, tmp) {
  const to = mkdtempSync(join(tmp, 'repo-'));
  const tracked = execFileSync('git', ['-C', repo, 'ls-files', '-z', '--', 'package.json', '**/package.json', 'package-lock.json', 'npm-shrinkwrap.json'], { encoding: 'utf8', maxBuffer: 1e8 });
  for (const file of new Set([...tracked.split('\0'), 'package-lock.json'])) {
    if (!file || file.split('/').includes('node_modules') || !isFile(join(repo, file))) continue;
    mkdirSync(dirname(join(to, file)), { recursive: true });
    copyFileSync(join(repo, file), join(to, file));
  }
  if (isFile(join(repo, '.npmrc'))) {
    const safe = readFileSync(join(repo, '.npmrc'), 'utf8').split('\n').filter((l) => !/auth|password|username|email|cert|key|token|\$\{/i.test(l));
    writeFileSync(join(to, '.npmrc'), safe.join('\n'));
  }
  return to;
}
