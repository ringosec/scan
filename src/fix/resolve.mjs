// Turns chosen upgrades into new package.json and lockfile contents. The repo is untrusted: npm runs on
// temporary copies of the manifests, lockfile and a filtered .npmrc, resolves only, and runs no scripts.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { lookupAdvisories } from '../advisories.mjs';
import { ageDays, pnpmTools, readPnpmProject } from './pnpm.mjs';
import { readYarnProject, yarnTools } from './yarn.mjs';

export const run = promisify(execFile);
const MIN_AGE_DAYS = 7;
const MAX_HOPS = 5; // fixed versions tried past a target that has its own advisory
const LOCK = 'package-lock.json';
const SHRINKWRAP = 'npm-shrinkwrap.json';
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const NAME = /^(@[A-Za-z0-9~-][\w.~-]*\/)?[A-Za-z0-9~-][\w.~-]*$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
export const STYLE = /^(\^|~|>=)?\s*v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// Everything else in a repo's .npmrc is left behind: it can name a git binary, a cache or a cutoff date.
const NPMRC = /^\s*(registry|@[\w.~-]+:registry|\/\/[^=]+|legacy-peer-deps|strict-peer-deps|force|install-strategy|replace-registry-host|engine-strict|min-release-age)\s*=/;
// npm error codes that mean "this upgrade does not resolve". Anything else (network, disk) is thrown.
const REASONS = {
  ERESOLVE: 'peer dependency conflict (ERESOLVE)',
  ETARGET: (days) => `no version published at least ${days} days ago satisfies one of its dependencies`,
  E404: 'a dependency is not in the registry (E404)',
  EALLOWGIT: 'needs a git dependency, which is refused',
  ENOGIT: 'needs a git dependency, which is refused',
  EUNSUPPORTEDPROTOCOL: 'a dependency uses an unsupported protocol',
  EOVERRIDE: 'conflicts with an override in package.json (EOVERRIDE)',
  EBADPLATFORM: 'does not support this platform (EBADPLATFORM)',
  EBADENGINE: 'does not support this Node version (EBADENGINE)',
};

export const json = (text, file) => {
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
};

// git, shorthand ("user/repo"), file and path specs. Registry ranges and tags have no "/" or ":".
export const isGitOrFile = (spec) => typeof spec === 'string' && !/^(npm:|workspace:|https?:(?!.*\.git(#|$)))/.test(spec) && /[/:]/.test(spec);

export const specs = (manifest) => SECTIONS.flatMap((s) => Object.entries(manifest[s] ?? {}));

// The folder a plain relative file: spec names, seen from `base`. Absolute, home and encoded paths have none.
const folderOf = (base, spec) => (/^file:(?![/~])[^%?#\\]+$/.test(spec) ? posix.join(base, spec.slice(5)).replace(/\/$/, '') : undefined);

// package.json text with the first spec of `name` replaced, in the file's own indentation and line ends.
function respec(text, name, spec) {
  const manifest = JSON.parse(text);
  manifest[SECTIONS.find((s) => manifest[s]?.[name] !== undefined)][name] = spec;
  const out = JSON.stringify(manifest, null, /^[ \t]+/m.exec(text)?.[0] ?? 2) + (/\s*$/.exec(text)[0] && '\n');
  return text.includes('\r\n') ? out.replaceAll('\n', '\r\n') : out;
}

// x.y.z order; a prerelease sorts before its release.
export function compare(a, b) {
  const [ac, ap] = a.split('+')[0].split(/-(.*)/), [bc, bp] = b.split('+')[0].split(/-(.*)/);
  const num = (x, y) => x.localeCompare(y, 'en', { numeric: true });
  return num(ac, bc) || (!ap || !bp ? (ap ? -1 : 0) + (bp ? 1 : 0) : num(ap, bp));
}

// Same line as ^target: the same major, or the same minor for 0.x.
export const line = (v) => v.split('.').slice(0, v.startsWith('0.') ? 2 : 1).join('.');

export function readInside(root, file) {
  const real = realpathSync(join(root, file));
  if (!real.startsWith(root + sep)) throw new Error(`${file} points outside the repo`);
  return readFileSync(real, 'utf8');
}

// The folder that holds the lockfile npm would use for `path`, and the files npm needs from it.
function readProject(repo, path) {
  const top = realpathSync(repo);
  const wanted = resolve(top, path);
  if (wanted !== top && !wanted.startsWith(top + sep)) throw new Error(`path "${path}" is outside the repo`);
  const has = (dir, file) => existsSync(join(dir, file));
  let dir = wanted;
  if (!has(dir, LOCK) && !has(dir, SHRINKWRAP) && has(top, 'package.json') && json(readInside(top, 'package.json'), 'package.json').workspaces) dir = top;
  // npm prefers a shrinkwrap over package-lock.json, and the fix PR may only write package-lock.json.
  if (has(dir, SHRINKWRAP)) throw new Error(`${SHRINKWRAP} is not supported (at "${path}")`);
  if (!has(dir, LOCK)) throw new Error(`no ${LOCK} lockfile at "${path}"`);
  const prefix = relative(top, dir);
  const read = (file) => readInside(top, join(prefix, file));

  const files = { [LOCK]: read(LOCK), 'package.json': read('package.json') };
  const lock = json(files[LOCK], LOCK);
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages) throw new Error(`lockfileVersion ${lock.lockfileVersion} is not supported; only 2 and 3`);
  const own = (key) => !key.split('/').includes('node_modules');
  // A file: dependency is allowed only on a real folder inside the project that the lockfile lists as a link.
  const folders = new Set();
  const allowed = (base, name, spec) => {
    const key = folderOf(base, spec);
    if (!key || !own(key) || !Object.hasOwn(lock.packages, key) || key.startsWith('..')) return false;
    if (!Object.entries(lock.packages).some(([k, e]) => e.link === true && e.resolved === key && `/${k}`.endsWith(`/node_modules/${name}`))) return false;
    if (!existsSync(join(dir, key)) || realpathSync(join(dir, key)) !== join(dir, key)) return false;
    folders.add(key);
    return true;
  };
  const refusedIn = (base, manifest) => specs(manifest).find(([name, spec]) => isGitOrFile(spec) && !(base !== null && allowed(base, name, spec)))?.[0];
  // The first dependency that is not from the registry, or undefined. A registry package may not have a file: one.
  const outsideRegistry = (packages) => {
    for (const [key, e] of Object.entries(packages)) {
      const name = /^(git|github:|file:)/.test(e.resolved ?? '') ? key.split('node_modules/').at(-1) : refusedIn(own(key) ? key : null, e);
      if (name !== undefined) return name;
    }
  };
  const refuse = (name) => {
    if (name !== undefined) throw new Error(`the repo has a git or file dependency, ${JSON.stringify(name)}; only registry dependencies and linked folders inside the project are supported`);
  };
  refuse(outsideRegistry(lock.packages));
  const workspaces = Object.keys(lock.packages).filter((k) => k && own(k));
  for (const key of workspaces) {
    if (key.split('/').includes('..') || key.startsWith('/')) throw new Error(`git or file dependency outside the project: "${key}"`);
    files[`${key}/package.json`] = read(`${key}/package.json`);
  }
  const manifests = Object.keys(files).filter((f) => f !== LOCK);
  for (const f of manifests) refuse(refusedIn(posix.dirname(f), json(files[f], f)));
  const npmrc = existsSync(join(dir, '.npmrc')) ? read('.npmrc').split('\n').filter((l) => NPMRC.test(l)) : [];
  return { dir, prefix, manifests, files, npmrc, folders, outsideRegistry };
}

/**
 * @param upgrades [{ name, target, direct }] in the order to try them; a target with its own advisory
 *        moves to that advisory's fixed version on the same major, and `upgraded` names the one used
 * @param pnpm also plan a pnpm-lock.yaml project (see pnpm.mjs)
 * @param yarn also plan a Yarn 1 yarn.lock project (see yarn.mjs)
 * @param skip `name@version` pairs of closed PRs: a target is never moved onto one
 * @param wholeOnly skip the leaveOneOut sets, which only a test run needs
 * @returns { upgraded: [{name,target,direct,remaining}], group: {file: content},
 *            leaveOneOut: [{without?, includes, files}], dropped: [{name,target,reason}] }
 */
export async function resolveUpgrades({ repo, path = '.', upgrades, registry, cache, osv, now = new Date(), skip = new Set(), wholeOnly = false, pnpm = false, yarn = false }) {
  const pnpmProject = pnpm ? readPnpmProject(repo, path) : null;
  const yarnProject = yarn && !pnpmProject ? readYarnProject(repo, path) : null;
  const project = pnpmProject ?? yarnProject ?? readProject(repo, path);
  const { manifests } = project;
  const temp = mkdtempSync(join(tmpdir(), 'ringosec-fix-'));
  let tools;
  try {
    // Same folder name as the source: npm writes it into the lockfile when package.json has no "name".
    const work = join(temp, basename(project.dir));
    const put = (files) => {
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(dirname(join(work, file)), { recursive: true });
        writeFileSync(join(work, file), content);
      }
    };
    const current = () => Object.fromEntries(Object.keys(project.files).map((f) => [f, readFileSync(join(work, f), 'utf8')]));
    const manifestOf = (file) => json(readFileSync(join(work, file), 'utf8'), file);
    const packagesNow = () => manifestOf(LOCK).packages;

    const ages = project.npmrc.map((l) => /^\s*min-release-age\s*=\s*(\d+)/.exec(l)?.[1]).filter(Boolean).map(Number);
    const days = Math.max(MIN_AGE_DAYS, ...ages, ...ageDays(project.npmrc));
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    put({ ...project.files, '.npmrc': project.npmrc.filter((l) => !/^\s*min(imum)?-release-age/i.test(l)).join('\n') });

    // No secrets from our environment: a repo's .npmrc could send ${VARS} to its own registry.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    const noGit = join(temp, 'no-git');
    const common = [
      '--ignore-scripts', '--audit=false', '--fund=false', '--update-notifier=false', '--global=false',
      // --before works on every npm in Node 24. --allow-git needs npm 11.10, so git itself is also made unrunnable.
      '--allow-git=none', `--git=${noGit}`,
      ...(registry ? [`--registry=${registry}`] : []), ...(cache ? [`--cache=${cache}`] : []),
    ];
    const npm = (args) => run('npm', [...args, ...common], { cwd: work, env, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });
    const resolving = ['--package-lock-only', '--package-lock=true', '--dry-run=false', `--before=${cutoff.toISOString()}`];

    const toolsFor = (pnpmProject && pnpmTools) || (yarnProject && yarnTools);
    tools = toolsFor && await toolsFor({ project, work, temp, cutoff, registry });

    const dropped = [];
    const drop = ({ name, target }, reason) => dropped.push({ name, target, reason });

    // Checks that do not depend on the other upgrades.
    const valid = upgrades.filter((u) => (NAME.test(u.name) && VERSION.test(u.target)) || drop(u, 'not a valid package name and exact version') === 0);
    const advisories = valid.length ? await lookupAdvisories(valid.map((u) => ({ name: u.name, version: u.target })), osv) : [];
    const candidates = [];
    for (let u of valid) {
      const asked = u;
      let hits = advisories.filter((a) => a.package === u.name && a.version === u.target);
      for (let hop = 0; hits.length && hop < MAX_HOPS; hop++) {
        // The lowest version past every advisory on this one; one with no fix ends the search.
        const next = hits.every((a) => VERSION.test(a.fixed) && line(a.fixed) === line(u.target) && compare(a.fixed, u.target) > 0)
          && hits.map((a) => a.fixed).sort(compare).at(-1);
        if (!next) break;
        u = { ...u, target: next };
        hits = await lookupAdvisories([{ name: u.name, version: next }], osv);
      }
      if (hits.length) { drop(asked, `the target has its own advisory, ${hits[0].id}`); continue; }
      if (u !== asked && skip.has(`${u.name}@${u.target}`)) { drop(u, 'closed'); continue; }
      let times;
      try { times = json((await npm(['view', u.name, 'time', '--json'])).stdout, 'npm view'); }
      catch (e) {
        if (!/code E404/.test(e.stderr)) throw e;
        times = {};
      }
      if (!Object.hasOwn(times, u.target)) drop(u, 'not published in the registry');
      else if (new Date(times[u.target]) > cutoff) drop(u, `published less than ${days} days ago`);
      else candidates.push(u);
    }

    async function addDirect({ name, target }) {
      const declared = [];
      const packages = packagesNow();
      const installed = (file, from) => {
        const at = dirname(file) === '.' ? '' : `${dirname(file)}/`;
        return (from[`${at}node_modules/${name}`] ?? from[`node_modules/${name}`])?.version;
      };
      for (const file of manifests) {
        const manifest = manifestOf(file);
        const spec = specs(manifest).find(([n]) => n === name)?.[1];
        if (spec === undefined) continue;
        // A workspace on another major keeps it: installing the target there would move it across majors.
        const now = installed(file, packages);
        if (!now || line(now) === line(target)) declared.push({ file, spec });
      }
      if (!declared.length) return 'not a direct dependency of this project';
      const odd = declared.find((d) => !STYLE.test(d.spec));
      if (odd) return `cannot keep the version range style "${odd.spec}"`;
      for (const { file, spec } of declared) {
        const style = STYLE.exec(spec)[1];
        if (project.folders.has(dirname(file))) {
          // npm cannot save into a linked folder. The exact version comes first, so the range cannot pick a newer one.
          for (const to of new Set([target, `${style ?? ''}${target}`])) {
            put({ [file]: respec(readFileSync(join(work, file), 'utf8'), name, to) });
            await npm(['install', ...resolving]);
          }
          continue;
        }
        const workspace = dirname(file) === '.' ? [] : [`--workspace=${dirname(file)}`];
        await npm(['install', `${name}@${target}`, ...(style ? [`--save-prefix=${style}`] : ['--save-exact']), '--save=true', ...workspace, ...resolving]);
      }
      const updated = packagesNow();
      const got = declared.every(({ file }) => installed(file, updated) === target);
      return got ? null : 'npm did not install the target version';
    }

    async function updateTransitive({ name, target }) {
      const kept = manifests.map((f) => [f, readFileSync(join(work, f), 'utf8')]);
      await (tools ? tools.update(name) : npm(['update', name, ...resolving]));
      put(Object.fromEntries(kept)); // a transitive update changes the lockfile only
      const same = copies(name).filter((v) => line(v) === line(target));
      return same.length && same.every((v) => compare(v, target) >= 0) ? null : "a parent's version range blocks the fixed version";
    }

    const copies = tools?.copies ?? ((name) => Object.entries(packagesNow())
      .filter(([key, e]) => (e.name ?? key.split('node_modules/').at(-1)) === name && key.includes('node_modules/') && e.version)
      .map(([, e]) => e.version));

    // An explicit install of a version that breaks a peer range exits 0 with only a warning, and so
    // leaves a lockfile `npm ci` rejects. `npm ls` names those; each is compared by kind and folder.
    async function problems() {
      if (tools) return tools.problems();
      if (project.npmrc.some((l) => /^\s*(legacy-peer-deps|force)\s*=\s*true/.test(l))) return []; // the repo opted out
      const { stdout } = await npm(['ls', '--all', '--json', '--package-lock-only']).catch((e) => {
        if (!/code ELSPROBLEMS/.test(e.stderr)) throw e;
        return e;
      });
      return (json(stdout, 'npm ls').problems ?? []).map((p) => p.replace(/ \S+@\S+ /, ' '));
    }
    let known;

    // One at a time, in order; a failing one is undone and reported.
    async function apply(list) {
      put(project.files);
      known ??= new Set(await problems());
      const applied = [], failed = [];
      for (const u of list) {
        const before = current();
        let reason;
        try {
          reason = await (u.direct ? (tools?.addDirect ?? addDirect)(u) : updateTransitive(u));
          if (!reason && (tools ? tools.outside() : project.outsideRegistry(packagesNow()) !== undefined)) reason = REASONS.EALLOWGIT;
          if (!reason && (await problems()).some((p) => !known.has(p))) reason = REASONS.ERESOLVE;
        } catch (e) {
          // Older npm has no --allow-git: it fails trying to spawn the git that is not there.
          const code = tools ? tools.codeOf(e) : e.stderr?.includes(noGit) ? 'EALLOWGIT' : /npm (?:error|ERR!) code (\w+)/.exec(e.stderr)?.[1];
          if (!Object.hasOwn(REASONS, code)) throw e;
          reason = typeof REASONS[code] === 'function' ? REASONS[code](days) : REASONS[code];
        }
        if (reason) { put(before); failed.push([u, reason]); }
        else applied.push(u);
      }
      const files = Object.fromEntries(Object.entries(current())
        .filter(([file, content]) => content !== project.files[file])
        .map(([file, content]) => [join(project.prefix, file).split(sep).join('/'), content]));
      return { applied, failed, files };
    }

    const whole = await apply(candidates);
    for (const [u, reason] of whole.failed) drop(u, reason);
    put(project.files);
    put(Object.fromEntries(Object.entries(whole.files).map(([f, c]) => [relative(project.prefix, f), c])));
    const upgraded = whole.applied.map((u) => ({
      name: u.name, target: u.target, direct: u.direct,
      // Older copies on the same major that this upgrade did not reach.
      remaining: [...new Set(copies(u.name).filter((v) => line(v) === line(u.target) && compare(v, u.target) < 0))],
    }));

    if (wholeOnly) return { upgraded, group: whole.files, leaveOneOut: [], dropped };
    const leaveOneOut = [];
    for (const out of whole.applied.length > 1 ? whole.applied : []) {
      const { applied, files } = await apply(whole.applied.filter((u) => u !== out));
      leaveOneOut.push({ without: out.name, includes: applied.map((u) => u.name), files });
    }
    // Two bad upgrades fail every set above, so each upgrade alone comes last, in the order given.
    for (const only of whole.applied.length > 2 ? whole.applied : []) {
      const { applied, files } = await apply([only]);
      leaveOneOut.push({ includes: applied.map((u) => u.name), files });
    }
    return { upgraded, group: whole.files, leaveOneOut, dropped };
  } finally {
    tools?.close?.();
    rmSync(temp, { recursive: true, force: true });
  }
}
