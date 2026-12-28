// `ringosec fix [path] [--alerts <file>]`: the weekly plan, written to this folder instead of a pull request.
// It installs nothing and tests nothing, and its text must never say otherwise.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { REASONS } from './body.mjs';
import { lockDir, planFix } from './plan.mjs';
import { resolveUpgrades } from './resolve.mjs';

const git = (cwd, ...args) => execFileSync('git', ['--literal-pathspecs', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Untracked and ignored files count too: git could not bring those back.
function refuseUncommitted(top, files) {
  const dirty = git(top, 'status', '--porcelain', '--ignored', '--untracked-files=all', '--', ...files).trimEnd();
  if (dirty) throw new Error(`uncommitted changes, so nothing was written: ${dirty.split('\n').map((l) => l.slice(3)).join(', ')}. Commit or stash them first`);
}

// All files or none.
function write(top, files) {
  const before = [];
  try {
    for (const [file, content] of Object.entries(files)) {
      const at = join(top, file);
      before.push([at, readFileSync(at)]);
      writeFileSync(at, content);
    }
  } catch (e) {
    for (const [at, content] of before) try { writeFileSync(at, content); } catch { /* the one that failed was not changed */ }
    throw e;
  }
}

const versions = (p) => `${p.name}${p.from?.length ? ` ${p.from.join(', ')}` : ''}${p.to ? ` → ${p.to}` : ''}`;
const ids = (p) => (p.advisories ?? []).map((a) => a.id).join(' ');
const left = ({ listed, warnings }) => (listed.length + warnings.length ? ['', 'Not upgraded:', ...[...warnings, ...listed]
  .map((p) => `  ${versions(p)}: ${Object.hasOwn(REASONS, p.reason) ? REASONS[p.reason] : p.reason} ${ids(p)}`.trimEnd())] : []);

// Alerts that match nothing are said, so the file never looks fully handled when it is not.
const unusedAlerts = ({ unused }) => (unused ? ['', `${unused} ${unused === 1 ? 'alert' : 'alerts'} in the file ${unused === 1 ? 'was' : 'were'} not used: not for a version in the lockfile, or not readable.`] : []);

/**
 * @param {string} dir folder with the package.json
 * @param {object} [options] passed to planFix: `alerts` from the command line, the rest for tests
 * @returns {Promise<{code: number, out: string}>} code 0: written, or nothing to fix; 1: advisories or unused alerts, but nothing to write
 */
export async function fix(dir, options = {}) {
  let top;
  // native: Windows can name a folder by its short form (RUNNER~1), and git answers with the long one.
  try { top = realpathSync.native(git(dir, 'rev-parse', '--show-toplevel').replace(/\n$/, '')); } catch {
    throw new Error(`${dir} is not in a git repository, so an upgrade could not be undone`);
  }
  const path = relative(top, realpathSync.native(dir)) || '.';
  const named = (d, file) => relative(top, join(d, file)).split(sep).join('/');
  const root = lockDir(top, path);
  refuseUncommitted(top, [named(root, 'package.json'), named(root, 'package-lock.json'), named(join(top, path), 'package.json')]);

  // The sets that leave one upgrade out are for test runs, and there are none here.
  const result = await planFix({ repo: top, path, resolveSets: (input) => resolveUpgrades({ ...input, wholeOnly: true }), ...options });
  if (result.nothing) {
    const rest = [...left(result), ...unusedAlerts(result)];
    return { code: rest.length ? 1 : 0, out: [`Nothing was written: ${result.nothing}.`, ...rest].join('\n') };
  }
  const { group, upgrades } = result.plan;
  // Planning takes a while: look again, at every file about to be written.
  refuseUncommitted(top, [...new Set([named(root, 'package.json'), named(root, 'package-lock.json'), ...Object.keys(group)])]);
  write(top, group);
  return { code: 0, out: [
    'Upgraded:',
    ...upgrades.map((p) => `  ${versions(p)}  ${ids(p)}${p.remaining?.length ? `  (older copies still installed: ${p.remaining.join(', ')})` : ''}${p.open?.length ? `  (still open: ${p.open.map((a) => a.id).join(' ')})` : ''}`),
    ...left(result.plan),
    ...unusedAlerts(result),
    '',
    `Wrote ${Object.keys(group).join(', ')}. Nothing was installed, and these upgrades are not tested.`,
    '',
    'Next: run `npm ci` and then your tests. To undo, run `git checkout -- ` with the files above.',
  ].join('\n') };
}
