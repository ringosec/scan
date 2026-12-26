// The packages a branch adds: the lockfile now against the one where the branch left its base.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCKS, chooseLocks, lookupAdvisories, readLockfiles } from './advisories.mjs';

function namesAt(dir, base, now) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 29 });
  let start;
  try { start = git('merge-base', '--end-of-options', base, 'HEAD').trim(); }
  catch { throw new Error(`git found no common commit for "${base}" and HEAD. In GitHub Actions, set \`fetch-depth: 0\` on actions/checkout`); }
  const tmp = mkdtempSync(join(tmpdir(), 'ringosec-base-'));
  try {
    const there = LOCKS.filter((f) => git('ls-tree', '--name-only', start, '--', f).trim());
    if (!there.length) return new Set(); // the branch adds the lockfile, so every package is new
    for (const f of there) writeFileSync(join(tmp, f), git('show', `${start}:./${f}`));
    if (there.includes('yarn.lock')) {
      // yarn.lock does not say which packages are the project's own, so the reader needs every package.json too.
      const input = execFileSync('git', ['-C', dir, 'archive', start, '--', ':(glob)**/package.json'], { stdio: 'pipe', maxBuffer: 1 << 29 });
      execFileSync('tar', ['-xf', '-', '-C', tmp], { input, stdio: 'pipe' });
    }
    const same = there.filter((f) => now.includes(f)); // a move to another package manager has none
    return new Set(readLockfiles(tmp, same.length ? same : there).packages.map((p) => p.name));
  } catch (e) {
    throw new Error(`could not read the lockfile at "${base}": ${e.message.split('\n')[0]}`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// Days since this version was published; null when the public registry does not have it.
async function age({ name, version }, registry) {
  let res;
  try {
    res = await fetch(`${registry}/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(30_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`status ${res.status}`);
    const at = Date.parse((await res.json()).time?.[version]);
    return Number.isNaN(at) ? null : Math.floor((Date.now() - at) / 86_400_000);
  } catch (e) { throw new Error(`the npm registry did not answer for ${name}: ${e.message}`); }
}

/** Packages whose name is not in the lockfile at the base. An upgrade of a package that was there is not new. */
export async function newPackages(dir, base, registry = process.env.RINGOSEC_NPM_URL || 'https://registry.npmjs.org') {
  const { read } = chooseLocks(dir);
  const before = namesAt(dir, base, read);
  const added = readLockfiles(dir, read).packages.filter((p) => !before.has(p.name));
  const advisories = await lookupAdvisories(added);
  for (let i = 0; i < added.length; i += 8) {
    await Promise.all(added.slice(i, i + 8).map(async (p) => {
      p.days = await age(p, registry);
      p.advisories = advisories.filter((a) => a.package === p.name && a.version === p.version);
    }));
  }
  return added;
}
