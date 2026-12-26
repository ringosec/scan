// The pnpm side of resolve.mjs: same rules, other files and commands. One project per lockfile;
// anything that could run repo code or that we cannot plan exactly stops with a reason.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { readLockfile } from '../advisories.mjs';
import { isGitOrFile, json, line, readInside, run, specs, STYLE } from './resolve.mjs';
import { compare } from './select.mjs';

export const LOCK = 'pnpm-lock.yaml';
const HOOKS = ['.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.js'];
const NPMRC = /^\s*(registry|@[\w.~-]+:registry|\/\/(?![^=]*tokenHelper)[^=]+|auto-install-peers|resolution-mode|dedupe-peer-dependents|dedupe-direct-deps|minimum-release-age)\s*=/i;
// Settings in package.json's "pnpm" that only shape the lockfile. Others can name files or downloads.
const SETTINGS = ['overrides', 'packageExtensions', 'peerDependencyRules', 'onlyBuiltDependencies', 'ignoredBuiltDependencies',
  'neverBuiltDependencies', 'allowedDeprecatedVersions', 'ignoredOptionalDependencies', 'supportedArchitectures', 'auditConfig'];
const NO_GIT = 'ringosec-no-git';

// The resolve.mjs reason for each pnpm error code. Any other failure is thrown.
const CODES = [
  [new RegExp(`${NO_GIT}|GIT_RESOLVE|GIT_`), 'EALLOWGIT'],
  [/ERR_PNPM_NO_(MATURE_)?MATCHING_VERSION|ERR_PNPM_MINIMUM_RELEASE_AGE/, 'ETARGET'],
  [/ERR_PNPM_PEER_DEP_ISSUES/, 'ERESOLVE'],
  [/ERR_PNPM_FETCH_404|RESOLVER_NETWORK_ERROR[^]*\b404\b/, 'E404'],
  [/ERR_PNPM_SPEC_NOT_SUPPORTED/, 'EUNSUPPORTEDPROTOCOL'],
];
export const codeOf = (e) => CODES.find(([re]) => re.test(`${e.stdout}\n${e.stderr}`))?.[1];

/** Same shape as resolve.mjs readProject, or null when `path` holds no pnpm lockfile. */
export function readPnpmProject(repo, path) {
  const top = realpathSync(repo);
  const dir = resolve(top, path);
  if ((dir !== top && !dir.startsWith(top + sep)) || !existsSync(join(dir, LOCK)) || existsSync(join(dir, 'package-lock.json'))) return null;
  const prefix = relative(top, dir);
  const read = (file) => readInside(top, join(prefix, file));
  const stop = (reason) => { throw new Error(`the weekly fix cannot plan this pnpm project: ${reason}`); };

  for (const at of new Set([dir, top])) {
    const hook = HOOKS.find((f) => existsSync(join(at, f)));
    if (hook) stop(`${hook} can change what is installed, and we never run it`);
    if (existsSync(join(at, 'pnpm-workspace.yaml'))) stop('pnpm-workspace.yaml (workspaces, catalogs and settings) is not supported yet');
  }
  const files = { [LOCK]: read(LOCK), 'package.json': read('package.json') };
  const manifest = json(files['package.json'], 'package.json');
  const version = /^pnpm@(\d+\.\d+\.\d+)(\+[\w.]+)?$/.exec(manifest.packageManager)?.[1];
  if (!version) stop('package.json needs an exact pnpm version in "packageManager"');
  // minimum-release-age came in 10.16; an older pnpm ignores it without a word.
  if (compare(version, '10.16.0') < 0) stop(`pnpm ${version} cannot hold back new releases; 10.16 or later can`);
  const odd = Object.keys(manifest.pnpm ?? {}).find((k) => !SETTINGS.includes(k));
  if (odd) stop(`the "pnpm.${odd}" setting is not supported`);
  if (manifest.devEngines?.runtime) stop('"devEngines.runtime" is not supported');
  const { skipped } = readLockfile(dir, { pnpm: true });
  const listed = [...specs(manifest), ...Object.entries(manifest.pnpm?.overrides ?? {})];
  if (skipped.git || skipped.file || listed.some(([, spec]) => isGitOrFile(spec))) stop('it has a git or file dependency');
  const npmrc = existsSync(join(dir, '.npmrc')) ? read('.npmrc').split('\n').filter((l) => NPMRC.test(l)) : [];
  return { dir, prefix, manifests: ['package.json'], files, npmrc, version };
}

export const ageDays = (npmrc) => npmrc.map((l) => /^\s*minimum-release-age\s*=\s*(\d+)/i.exec(l)?.[1])
  .filter(Boolean).map((minutes) => Math.ceil(minutes / 1440));

/** The package manager's part of resolveUpgrades, on the copy in `work`. */
export async function pnpmTools({ project, work, temp, cutoff, registry }) {
  // pnpm runs `git ls-remote` even with block-exotic-subdeps, so a git that only fails comes first on PATH.
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho ${NO_GIT} >&2\nexit 1\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, COREPACK_ENABLE_NETWORK: '0', CI: 'true' };
  const age = Math.max(0, Math.ceil((Date.now() - cutoff.getTime()) / 60_000));
  const common = [
    '--ignore-scripts', '--ignore-pnpmfile', '--ignore-workspace', `--store-dir=${join(temp, 'store')}`, `--cache-dir=${join(temp, 'cache')}`,
    `--config.minimum-release-age=${age}`,
    '--config.pm-on-fail=ignore', '--config.manage-package-manager-versions=false', // never download another pnpm
    '--config.trust-lockfile=true', // a young version that is already locked is not ours to refuse
    '--config.strict-peer-dependencies=false', // problems() compares with what was already broken
    ...(registry ? [`--registry=${registry}`] : []),
  ];
  const pnpm = (args, flags = common) => run('pnpm', [...args, ...flags], { cwd: work, env, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });
  const install = (...args) => pnpm(['install', '--lockfile-only', '--no-frozen-lockfile', ...args]);

  const got = await run('pnpm', ['--version', '--config.pm-on-fail=ignore', '--config.manage-package-manager-versions=false'], { cwd: work, env, timeout: 60_000 })
    .then((r) => r.stdout.trim(), () => '');
  if (got !== project.version) throw new Error(`pnpm ${project.version} is not installed here; it is the version package.json names`);

  const at = (file) => join(work, file);
  const locked = () => readLockfile(work, { pnpm: true }).packages;
  // The shape of package-lock.json's packages, so resolve.mjs reads both the same way.
  const packages = () => Object.fromEntries(locked().map((p) => [`node_modules/.pnpm/${p.name}@${p.version}/node_modules/${p.name}`, { version: p.version }]));
  const direct = (name) => locked().find((p) => p.name === name && p.direct)?.version;

  async function addDirect({ name, target }) {
    const text = readFileSync(at('package.json'), 'utf8');
    const manifest = json(text, 'package.json');
    const section = ['dependencies', 'devDependencies', 'optionalDependencies'].find((s) => Object.hasOwn(manifest[s] ?? {}, name));
    const now = direct(name);
    if (!section || (now && line(now) !== line(target))) return 'not a direct dependency of this project';
    const spec = manifest[section][name];
    if (!STYLE.test(spec)) return `cannot keep the version range style "${spec}"`;
    const indent = /^[ \t]+/m.exec(text)?.[0] ?? '  ';
    const write = (value) => {
      manifest[section][name] = value;
      writeFileSync(at('package.json'), JSON.stringify(manifest, null, indent) + (text.endsWith('\n') ? '\n' : ''));
    };
    // The exact version first, so pnpm locks it and not a newer one; then the range in its old style.
    write(target);
    await install();
    const style = STYLE.exec(spec)[1];
    if (style) { write(style + target); await install(); }
    return direct(name) === target ? null : 'pnpm did not install the target version';
  }

  // Broken peer ranges, without the versions an upgrade moves. pnpm only warns about them.
  async function problems() {
    if (compare(project.version, '11.0.0') >= 0) {
      // It only reads the lockfile, and pnpm 11 refuses the install flags here.
      const { stdout } = await pnpm(['peers', 'check', '--json'], common.filter((flag) => flag.startsWith('--config.'))).catch((e) => {
        if (!/^\s*\{/.test(e.stdout)) throw e;
        return e;
      });
      return Object.values(json(stdout, 'pnpm peers check')).flatMap(({ bad = {}, missing = {} }) =>
        Object.entries(bad).concat(Object.entries(missing)).flatMap(([peer, found]) =>
          found.map((f) => `${f.parents.map((p) => p.name).join('>')} wants ${peer}@${f.wantedRange}`)));
    }
    const lock = readFileSync(at(LOCK));
    const { stdout, stderr } = await install('--fix-lockfile'); // resolves again, and so warns again
    writeFileSync(at(LOCK), lock);
    let parent = '';
    return `${stdout}\n${stderr}`.split('\n').flatMap((l) => {
      parent = /─┬ (\S+) \S+$/.exec(l.trimEnd())?.[1] ?? parent;
      const peer = /✕ (?:unmet|missing) peer (.+?)(?:: found .*)?$/.exec(l.trimEnd())?.[1];
      return peer ? [`${parent} wants ${peer}`] : [];
    });
  }

  return {
    packages, addDirect, problems, codeOf,
    outside: () => { const { skipped } = readLockfile(work, { pnpm: true }); return Boolean(skipped.git || skipped.file); },
    update: (name) => pnpm(['update', name, '--depth=Infinity', '--no-save', '--lockfile-only']),
  };
}
