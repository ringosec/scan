// The Yarn 1 side of resolve.mjs: same rules, other files and commands. One project per lockfile.
// Yarn runs on a copy of package.json and yarn.lock with an empty home, so no rc file of the repo
// (yarn-path, plugins, tokens) reaches it, and it runs no scripts.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { readLockfile } from '../advisories.mjs';
import { isGitOrFile, json, readInside, run, specs, STYLE } from './resolve.mjs';
import { line } from './select.mjs';

export const LOCK = 'yarn.lock';
const PUBLIC = 'https://registry.yarnpkg.com';
const NO_GIT = 'ringosec-no-git';

// The resolve.mjs reason for each yarn failure. Any other failure is thrown.
const CODES = [
  [new RegExp(NO_GIT), 'EALLOWGIT'],
  [/Couldn't find any versions for /, 'ETARGET'],
  [/Couldn't find package |registry\.\S+: Not found|": Not found/, 'E404'],
];
const codeOf = (e) => CODES.find(([re]) => re.test(`${e.stdout}\n${e.stderr}`))?.[1];

/** Same shape as resolve.mjs readProject, or null when `path` holds no yarn.lock. */
export function readYarnProject(repo, path) {
  const top = realpathSync(repo);
  let dir = resolve(top, path);
  if (dir !== top && !dir.startsWith(top + sep)) return null;
  const stop = (reason) => { throw new Error(`the weekly fix cannot plan this Yarn project: ${reason}`); };
  const workspaces = () => existsSync(join(top, 'package.json')) && json(readInside(top, 'package.json'), 'package.json').workspaces;
  if (!existsSync(join(dir, LOCK)) && existsSync(join(top, LOCK)) && workspaces()) dir = top;
  if (!existsSync(join(dir, LOCK)) || ['package-lock.json', 'pnpm-lock.yaml', 'npm-shrinkwrap.json'].some((f) => existsSync(join(dir, f)))) return null;
  const prefix = relative(top, dir);
  const read = (file) => readInside(top, join(prefix, file));

  const files = { [LOCK]: read(LOCK), 'package.json': read('package.json') };
  const manifest = json(files['package.json'], 'package.json');
  const newer = 'Yarn 1 only; this project uses a newer Yarn or another package manager';
  if (!/^# yarn lockfile v1\r?$/m.test(files[LOCK]) || /^__metadata:/m.test(files[LOCK])) stop(newer);
  if (manifest.packageManager !== undefined && !/^yarn@1\.\d+\.\d+(\+[\w.]+)?$/.test(manifest.packageManager)) stop(newer);
  if (manifest.workspaces) stop('workspaces are not supported yet');
  if (manifest.resolutions) stop('"resolutions" is not supported yet');
  if (manifest.flat) stop('"flat" is not supported');

  // Of the rc files only the registry and the release age are read; yarn never sees the files.
  const npmrc = [];
  let registry;
  for (const at of new Set([top, dir])) {
    if (existsSync(join(at, '.yarnrc.yml'))) stop(newer);
    for (const file of ['.npmrc', '.yarnrc']) {
      if (!existsSync(join(at, file))) continue;
      for (const l of readInside(top, join(relative(top, at), file)).split(/\r?\n/)) {
        const [, quoted, bare, value] = /^\s*(?:"([^"]*)"|([^\s=#;"]+))(?:\s*=\s*|\s+)(.*?)\s*$/.exec(l) ?? [];
        const key = quoted ?? bare;
        if (!key) continue;
        if (/^@[^:]+:registry$/.test(key)) stop(`a scoped registry (${file}) is not supported yet`);
        if (key === 'yarn-offline-mirror') stop('an offline mirror is not supported');
        if (key === 'min-release-age') npmrc.push(l);
        if (key === 'registry') registry = value.replace(/^"(.*)"$/, '$1');
      }
    }
  }
  if (registry !== undefined && !/^https?:\/\/[^\s$]+$/.test(registry)) stop('its registry is not a plain http(s) address');
  if (registry) npmrc.push(`registry=${registry}`);

  // The spec first: the lockfile reader rejects a lockfile that lacks an entry for it.
  const refused = () => stop('it has a git or file dependency');
  if (specs(manifest).some(([, spec]) => isGitOrFile(spec) || /^link:/.test(spec))) refused();
  const { skipped } = readLockfile(dir, { file: LOCK });
  if (skipped.git || skipped.file) refused();
  // A tarball on this machine is not from the registry either.
  if (/^ {2}resolved (?!"?https?:\/\/)/m.test(files[LOCK])) refused();
  return { dir, prefix, manifests: ['package.json'], files, npmrc, registry };
}

// Yarn 1 has no release age setting, so it reads the registry through this: versions newer than the
// cutoff are left out. Tarballs are still fetched from, and locked to, the registry's own addresses.
async function olderThan(cutoff, upstream) {
  const server = createServer(async (req, res) => {
    try {
      const got = await fetch(upstream.replace(/\/+$/, '') + req.url, { headers: { accept: 'application/json' } });
      if (!got.ok) { res.writeHead(got.status); return res.end(); }
      const doc = await got.json();
      for (const v of Object.keys(doc.versions ?? {})) if (!(new Date(doc.time?.[v]) <= cutoff)) delete doc.versions[v];
      const tags = Object.entries(doc['dist-tags'] ?? {}).filter(([, v]) => Object.hasOwn(doc.versions, v));
      const newest = Object.keys(doc.versions).filter((v) => !v.includes('-')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
      doc['dist-tags'] = { ...(newest && { latest: newest }), ...Object.fromEntries(tags) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(doc));
    } catch { res.writeHead(502); res.end(); }
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The package manager's part of resolveUpgrades, on the copy in `work`. */
export async function yarnTools({ project, work, temp, cutoff, registry }) {
  // Yarn runs git for a git dependency, so a git that only fails comes first on PATH.
  const bin = join(temp, 'bin');
  const home = join(temp, 'home');
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho ${NO_GIT} >&2\nexit 1\n`, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, CI: 'true', YARN_IGNORE_PATH: '1',
    // A corepack shim must not download anything, or follow package.json to another program.
    COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_PROJECT_SPEC: '0', COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), '.cache/node/corepack'),
  };
  const options = { cwd: work, env, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 };

  const got = await run('yarn', ['--version'], options).then((r) => r.stdout.trim(), () => '');
  if (!got.startsWith('1.')) throw new Error('Yarn 1 is not installed here, and we do not download it; install it first (npm install -g yarn@1)');

  const proxy = await olderThan(cutoff, registry ?? project.registry ?? PUBLIC);
  const install = () => run('yarn', ['install', '--ignore-scripts', '--ignore-engines', '--ignore-platform', '--no-bin-links',
    '--non-interactive', '--no-progress', `--cache-folder=${join(temp, 'cache')}`, `--registry=${proxy.url}`], options);

  const at = (file) => join(work, file);
  const lock = () => readLockfile(work, { file: LOCK });
  const keys = (header) => header.slice(0, -1).split(', ').map((k) => k.replace(/^"(.*)"$/, '$1'));
  // The shape of package-lock.json's packages, so resolve.mjs reads both the same way.
  const packages = () => Object.fromEntries(lock().packages.map((p) => [`node_modules/.yarn/${p.name}@${p.version}/node_modules/${p.name}`, { version: p.version }]));
  const direct = (name) => lock().packages.find((p) => p.name === name && p.direct)?.version;

  function rename(from, to) {
    const quoted = (k) => (/^[a-z]/i.test(k) && !/[\s:,"\\[\]]/.test(k) ? k : JSON.stringify(k));
    writeFileSync(at(LOCK), readFileSync(at(LOCK), 'utf8').replace(/^[^\s#].*:$/gm, (header) => (keys(header).includes(from)
      ? `${keys(header).map((k) => quoted(k === from ? to : k)).join(', ')}:` : header)));
  }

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
    // The exact version first, so yarn locks it and not a newer one; then the range in its old style.
    // Yarn would resolve that range anew, so the locked entry is renamed to it before the install.
    write(target);
    await install();
    const style = STYLE.exec(spec)[1];
    if (style) {
      write(style + target);
      rename(`${name}@${target}`, `${name}@${style}${target}`);
      await install();
    }
    return direct(name) === target ? null : 'yarn did not install the target version';
  }

  // Yarn 1 has no update for a transitive package: without its entries, the install locks it again.
  // An alias (`other@npm:name@range`) is a copy of the package too.
  async function update(name) {
    const blocks = readFileSync(at(LOCK), 'utf8').split(/\r?\n\r?\n/);
    const of = (k) => k.startsWith(`${name}@`) || k.includes(`@npm:${name}@`);
    writeFileSync(at(LOCK), blocks.filter((b) => !keys(/^[^\s#].*:(?=\r?$)/m.exec(b)?.[0] ?? ':').some(of)).join('\n\n'));
    await install();
  }

  // Broken peer ranges, without the versions an upgrade moves. Yarn only warns about them, and only
  // when it links again.
  async function problems() {
    rmSync(at('node_modules'), { recursive: true, force: true });
    const { stderr } = await install();
    return stderr.split('\n').flatMap((l) => {
      const [, from, peer] = /"([^"]*)" has (?:unmet|incorrect) peer dependency "(.+)"/.exec(l) ?? [];
      return peer ? [`${from.replace(/(?<=[^\s>])@[^@\s>]+(?=\s|$)/g, '')} wants ${peer}`] : [];
    });
  }

  return {
    packages, addDirect, update, problems, codeOf, close: proxy.close,
    outside: () => { const { skipped } = lock(); return Boolean(skipped.git || skipped.file); },
  };
}
