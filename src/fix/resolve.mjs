// Turns chosen upgrades into new package.json and lockfile contents. The repo is untrusted: npm runs on
// temporary copies of the manifests, lockfile and a filtered .npmrc, resolves only, and runs no scripts.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { lookupAdvisories, parseJson } from '../advisories.mjs';
import { ageDays, pnpmTools, readPnpmProject } from './pnpm.mjs';
import { compare, line } from './select.mjs';
import { readYarnProject, yarnTools } from './yarn.mjs';

export const run = promisify(execFile);
const MIN_AGE_DAYS = 7;
const LATER_TRIES = 3; // higher versions tried when the target brings in a package with an advisory
const MAX_HOPS = 5; // fixed versions tried past a target that has its own advisory
const LOCK = 'package-lock.json';
const SHRINKWRAP = 'npm-shrinkwrap.json';
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const NAME = /^(@[A-Za-z0-9~-][\w.~-]*\/)?[A-Za-z0-9~-][\w.~-]*$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const KEEP_STYLE = 'cannot keep the version range style';
const BRINGS_IN = 'brings in';
export const STYLE = /^(\^|~|>=|=)?\s*v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// Everything else in a repo's .npmrc is left behind: it can name a git binary, a cache or a cutoff date.
const NPMRC = /^\s*(registry|@[\w.~-]+:registry|\/\/[^=]+|legacy-peer-deps|strict-peer-deps|force|install-strategy|replace-registry-host|engine-strict|min-release-age)\s*=/;
// npm error codes that mean "this upgrade does not resolve". Anything else (network, disk) is thrown.
const REASONS = {
  ERESOLVE: 'peer dependency conflict (ERESOLVE)',
  ETARGET: (days) => `no version published at least ${days} days ago satisfies one of its dependencies`,
  E404: 'a dependency is not in the registry (E404)',
  E401: 'the registry refused to show one of its dependencies',
  E403: 'the registry refused to show one of its dependencies',
  EALLOWGIT: 'needs a git dependency, which is refused',
  ENOGIT: 'needs a git dependency, which is refused',
  EUNSUPPORTEDPROTOCOL: 'a dependency uses an unsupported protocol',
  EOVERRIDE: 'conflicts with an override in package.json (EOVERRIDE)',
  EBADPLATFORM: 'does not support this platform (EBADPLATFORM)',
  EBADENGINE: 'does not support this Node version (EBADENGINE)',
};

const PARENT = "a parent's version range blocks the fixed version";
// The ranges that are shown and passed to `npm view`: versions and comparators only, never a URL or an alias.
const RANGE = /^[\w.^~<>=*| +-]{1,80}$/;

export const REFUSED = 'the registry refused to show this package';
// Not npm's own message: that holds the registry's text and an address that can carry a login.
const SILENT = 'the npm registry did not answer, so the upgrades could not be checked; run the workflow again later';
const DOWN = /^(E429|E5\d\d|FETCH_ERROR|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EIDLETIMEOUT|ERR_SOCKET_TIMEOUT)$/;
// The message of the error when `deadline` passes before the group is resolved.
export const LATE = 'the plan ran out of time';
// Most characters in all the smaller sets of one plan.
const MAX_SETS = 100_000_000;
const isLate = (e) => e.message === LATE;
// An extra try that cannot even ask the registry leaves `value`; one that is out of time ends the run.
const unlessLate = (value) => (e) => { if (isLate(e)) throw e; return value; };
const codeOf = (e) => /npm (?:error|ERR!) code (\w+)/.exec(e.stderr)?.[1];
const firstThree = (list) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}`;
// The line for an upgrade that is left out although it fixes some: the reader can choose.
const tradeOffText = (version, fixed, but) => `${version} would fix ${fixed} ${fixed === 1 ? 'advisory' : 'advisories'} but ${but}, so it is left out. Your call.`;

// [program, args] that run npm. On Windows npm is npm.cmd, which starts only through a shell; a shell would read names
// and paths as commands, so node runs npm's own script instead. A relative PATH entry could be the repo's, so it is skipped.
export function npmStart(args, platform = process.platform, path = process.env.PATH) {
  if (platform !== 'win32') return ['npm', args];
  const cli = (path ?? '').split(';').filter((dir) => isAbsolute(dir) && existsSync(join(dir, 'npm.cmd')))
    .map((dir) => join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')).find((file) => existsSync(file));
  if (!cli) throw new Error('npm was not found on PATH, so no upgrade could be checked');
  return [process.execPath, [cli, ...args]];
}

const LEGACY = 'this project only installs with --legacy-peer-deps; add `legacy-peer-deps=true` to .npmrc and commit it';
const OTHER_NODE = 'this project asks for another Node version than this job runs; put the version it needs in .nvmrc or .node-version and commit it';
const OTHER_NPM = 'this project asks for another npm version than this job runs (devEngines in package.json); name a Node version that comes with it in .nvmrc, or set onFail to "warn"';

const UNREADABLE_AGE = 'npm cannot read min-release-age in .npmrc as a number of days; write it as a plain number, such as min-release-age=30, and commit it';
// The value as npm reads it: quotes around all of it go, else a comment does. NaN when npm refuses it.
const releaseAge = (line) => {
  const value = line.slice(line.indexOf('=') + 1).trim();
  return Number(/^(["'])(.*)\1$/.exec(value)?.[2] ?? value.split(/[;#]/)[0]);
};

const oldNpm = (v) => `this job runs npm ${v}, which cannot work with this project's lockfile version; put Node 16 or newer in .nvmrc or .node-version and commit it`;
const blockedBy = (blocked, dropped = []) => ({ upgraded: [], group: {}, leaveOneOut: [], dropped, blocked });

export const json = (text, file) => {
  try { return parseJson(text); }
  catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
};
// npm 12 prints an object asked from `npm view` as a list of one; older versions print the object itself.
const viewed = (text) => {
  const answer = json(text, 'npm view');
  return Array.isArray(answer) && answer.length === 1 ? answer[0] : answer;
};

// git, shorthand ("user/repo"), file and path specs. Registry ranges and tags have no "/" or ":".
export const isGitOrFile = (spec) => typeof spec === 'string' && !/^(npm:|workspace:|https?:(?!.*\.git(#|$)))/.test(spec) && /[/:]/.test(spec);

export const specs = (manifest) => SECTIONS.flatMap((s) => Object.entries(manifest[s] ?? {}));

// The folder a plain relative file: spec names, seen from `base`. Absolute, home and encoded paths have none.
const folderOf = (base, spec) => (/^file:(?![/~])[^%?#\\]+$/.test(spec) ? posix.join(base, spec.slice(5)).replace(/\/$/, '') : undefined);

const nameAt = (key, e) => e.name ?? key.split('node_modules/').at(-1);

// The package whose own tarball holds the copy at `key`: npm cannot change that copy. A copy the project itself
// bundles has no such package, and npm can change it.
function holder(key, packages) {
  if (!packages[key].inBundle) return undefined;
  for (let at = key, i; (i = at.lastIndexOf('/node_modules/')) > 0;) {
    at = at.slice(0, i);
    if (at.includes('node_modules/') && packages[at] && !packages[at].inBundle) return nameAt(at, packages[at]);
  }
  return undefined;
}

// Installed copies of `name` on the same major as `target`.
const sameLine = (packages, name, target) => Object.entries(packages)
  .filter(([key, e]) => key.includes('node_modules/') && e.version && nameAt(key, e) === name && line(e.version) === line(target))
  .map(([key, e]) => ({ key, version: e.version, inside: holder(key, packages) }));

/** Copies on the same major that are still below `target`, as text: "1.0.0", or "1.0.0 inside big" for a bundled one. */
export const olderCopies = (packages, name, target) => [...new Set(sameLine(packages, name, target)
  .filter((c) => compare(c.version, target) < 0).sort((a, b) => compare(a.version, b.version))
  .map((c) => (c.inside ? `${c.version} inside ${c.inside}` : c.version)))];

// The overrides entries for `name`, nested and "." forms included: the keys that lead to each.
const overridesOf = (overrides, name, path = []) => Object.entries(overrides ?? {}).flatMap(([key, value]) => {
  const own = key === '.' ? path.at(-1) : key;
  const at = [...path, key];
  if (typeof value === 'object') return overridesOf(value, name, at);
  return own?.replace(/(?!^)@.*/, '') === name ? [{ path: at, value }] : [];
});

export function readInside(root, file) {
  const real = realpathSync(join(root, file));
  if (!real.startsWith(root + sep)) throw new Error(`${file} points outside the repo`);
  return readFileSync(real, 'utf8');
}

// The folder whose lockfile covers `path`: its own, or the root's when `path` is one of the root's workspaces.
// The caller has checked that `path` is inside `top`.
export function lockFolder(top, path) {
  const dir = resolve(top, path);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`there is no folder "${path}"`);
  if (dir === top || [LOCK, SHRINKWRAP].some((f) => existsSync(join(dir, f))) || !existsSync(join(top, 'package.json'))) return dir;
  let lock;
  try {
    if (!parseJson(readInside(top, 'package.json')).workspaces) return dir;
    lock = parseJson(readInside(top, LOCK));
  } catch {
    return top; // the caller says what is wrong there, and plans nothing
  }
  // npm lists every workspace by its folder. An old lockfile has no such list, and the caller refuses it.
  return !lock.packages || Object.hasOwn(lock.packages, relative(top, dir).split(sep).join('/')) ? top : dir;
}

// The folder that holds the lockfile npm would use for `path`, and the files npm needs from it.
// `init --fix` calls it too, so what planning would refuse is said before there is a file to commit.
export function readProject(repo, path) {
  const top = realpathSync(repo);
  const wanted = resolve(top, path);
  if (wanted !== top && !wanted.startsWith(top + sep)) throw new Error(`path "${path}" is outside the repo`);
  const has = (dir, file) => existsSync(join(dir, file));
  const dir = lockFolder(top, path);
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
 * @param upgrades [{ name, target, direct, open?, fixes? }] in the order to try them; a target with its own advisory
 *        moves to that advisory's fixed version on the same major, and `upgraded` names the one used.
 *        `open`: advisory ids the plan already lists as not fixed; the target may have those
 *        `fixes`: [{ id, fixed }] what the target fixes; when it is too new or has its own advisory, a version that
 *        fixes some and adds none is used (none: the reason says what the newest one would fix and add), and its `late` says why others stay open: { [id]: { tooNew: days } or { ownAdvisory: id } }
 * @param skip `name@version` pairs of closed PRs: a target is never moved onto one
 * @param deadline epoch ms: no npm call runs past it. Before the group is done it throws LATE; after, the smaller sets
 *        that do not fit are left out and `late` is true
 * @param memo a Map that calls with the same repo can share: what npm answered to `view`, `ls`, `install` and `update`,
 *        by the arguments and the files read. A repeat is not run again. Failures are never kept
 * @param pnpm also plan a pnpm-lock.yaml project (see pnpm.mjs)
 * @param yarn also plan a Yarn 1 yarn.lock project (see yarn.mjs)
 * @param wholeOnly skip the leaveOneOut sets, which only a test run needs
 * @returns { upgraded: [{name,target,direct,remaining,open?,late?,along?}], group: {file: content},
 *            leaveOneOut: [{without?, includes, files}], dropped: [{name,target,reason}],
 *            late?: planning time ran short, so not everything was tried,
 *            blocked?: why nothing can be upgraded, when the project itself is the cause }
 */
export async function resolveUpgrades({ repo, path = '.', upgrades, registry, cache, osv, now = new Date(), skip = new Set(), deadline = Infinity, memo, major = false, wholeOnly = false, pnpm = false, yarn = false }) {
  const began = Date.now();
  const pnpmProject = pnpm ? readPnpmProject(repo, path) : null;
  const yarnProject = yarn && !pnpmProject ? readYarnProject(repo, path) : null;
  const project = pnpmProject ?? yarnProject ?? readProject(repo, path);
  const { manifests } = project;
  const temp = mkdtempSync(join(tmpdir(), 'ringosec-fix-'));
  let tools; // pnpm's or Yarn's commands, for their projects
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
    const packagesNow = () => (tools ? tools.packages() : manifestOf(LOCK).packages);

    const days = Math.max(MIN_AGE_DAYS, ...project.npmrc.filter((l) => /^\s*min-release-age/.test(l)).map(releaseAge), ...ageDays(project.npmrc));
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    if (Number.isNaN(cutoff.getTime())) return blockedBy(UNREADABLE_AGE);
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
    const timeLeft = () => {
      const left = Math.ceil(deadline - Date.now());
      if (left <= 0) throw new Error(LATE);
      return left;
    };
    // What `ask` answers, and what it leaves in `files`, from `memo` when the same was asked of the same files before.
    // `common` is left out of the key but for the registry and cache: the rest is fixed, or a path in this temp folder.
    const remember = async (args, files, ask) => {
      timeLeft();
      if (!memo) return ask();
      const read = () => Object.fromEntries(files.map((f) => [f, readFileSync(join(work, f), 'utf8')]));
      const key = createHash('sha256').update(JSON.stringify([args, registry, cache, env, basename(work), project.npmrc, read()])).digest('hex');
      const had = memo.get(key);
      if (had) {
        put(had.left);
        return had.answer;
      }
      const answer = await ask();
      memo.set(key, { answer, left: read() });
      return answer;
    };
    const spawn = async (args) => {
      const left = timeLeft();
      return run(...npmStart([...args, ...common]), { cwd: work, env, timeout: Math.min(180_000, left), maxBuffer: 64 * 1024 * 1024 })
        // SIGTERM is our own time limit.
        .catch((e) => {
          if (e.signal === 'SIGTERM' && left < 180_000) throw new Error(LATE);
          throw e.signal === 'SIGTERM' || DOWN.test(codeOf(e)) ? new Error(SILENT) : e;
        });
    };
    const inputs = () => [...Object.keys(project.files), '.npmrc'];
    const npm = (args) => {
      if (args[0] === 'view') return remember(args, [], () => spawn(args));
      if (args[0] === 'install' || args[0] === 'update') return remember(args, inputs(), () => spawn(args));
      return spawn(args);
    };
    const resolving = ['--package-lock-only', '--package-lock=true', '--dry-run=false', `--before=${cutoff.toISOString()}`];

    // npm 6 comes with Node 14 and older, and reads and writes only lockfile version 1.
    const version = (await npm(['--version'])).stdout.trim();
    if (/^[1-6]\.\d+\.\d+$/.test(version)) return blockedBy(oldNpm(version));

    // The project's own rules can refuse this npm or Node for every command; then no upgrade is to blame.
    if (!pnpmProject && !yarnProject && (manifestOf('package.json').devEngines || project.npmrc.some((l) => /^\s*engine-strict\s*=/.test(l)))) {
      const refusal = await npm(['ci', '--dry-run']).then(() => null, (e) => e);
      const code = refusal && codeOf(refusal);
      if (code === 'EBADENGINE') return blockedBy(OTHER_NODE);
      if (code === 'EBADDEVENGINES') return blockedBy(/Invalid devEngines\.runtime/.test(refusal.stderr) ? OTHER_NODE : OTHER_NPM);
    }
    const toolsFor = (pnpmProject && pnpmTools) || (yarnProject && yarnTools);
    tools = toolsFor && await toolsFor({ project, work, temp, cutoff, registry });
    const original = packagesNow();

    // When each version was published. Any other answer is an error, so a new npm format never reads as "not published".
    const publishDates = async (name) => {
      const times = viewed((await npm(['view', name, 'time', '--json'])).stdout);
      if (!times || typeof times !== 'object' || Array.isArray(times) || !Object.values(times).some((at) => typeof at === 'string' && !Number.isNaN(Date.parse(at)))) {
        throw new Error(`npm ${version} gave an answer that does not hold the publish dates of ${name}`);
      }
      return times;
    };

    const dropped = [];
    const drop = ({ name, target }, reason) => dropped.push({ name, target, reason });

    // Checks that do not depend on the other upgrades.
    const valid = upgrades.filter((u) => (NAME.test(u.name) && VERSION.test(u.target)) || drop(u, 'not a valid package name and exact version') === 0);
    const advisories = valid.length ? await lookupAdvisories(valid.map((u) => ({ name: u.name, version: u.target })), osv) : [];
    // The highest version that is old enough, fixes at least one of the advisories and has none that is new here.
    // Never below an installed copy, and never one that still has malware.
    async function older({ name, target, fixes = [], open = [] }, times) {
      const installed = sameLine(original, name, target);
      const young = (v) => new Date(times[v]) > cutoff;
      const published = fixes.length ? [json((await npm(['view', name, 'versions', '--json'])).stdout, 'npm view')].flat() : [];
      const fits = published.filter((v) => /^\d+\.\d+\.\d+$/.test(v) && line(v) === line(target) && Object.hasOwn(times, v) && !young(v)
        && !skip.has(`${name}@${v}`) && installed.every((c) => compare(c.version, v) <= 0)
        && fixes.some((a) => compare(a.fixed, v) <= 0)).sort(compare).reverse();
      const found = fits.length ? await lookupAdvisories(fits.map((version) => ({ name, version })), osv) : [];
      // OSV does not know another scanner's alert: it is still open below its own fixed version.
      const idsAt = (v) => [...found.filter((a) => a.package === name && a.version === v), ...fixes.filter((a) => a.onlyAlert && compare(a.fixed, v) > 0)].map((a) => a.id);
      const known = [...open, ...fixes.map((a) => a.id)].filter((id) => !id.startsWith('MAL-'));
      for (const version of fits) {
        const left = idsAt(version);
        if (left.every((id) => known.includes(id)) && fixes.some((a) => !left.includes(a.id))) {
          const late = Object.fromEntries(fixes.filter((a) => left.includes(a.id)).map((a) => {
            const own = idsAt(a.fixed).find((id) => !known.includes(id));
            return [a.id, young(a.fixed) ? { tooNew: days } : own ? { ownAdvisory: own } : {}];
          }));
          return { target: version, open: left, late };
        }
      }
      // None is clean: what the newest one would fix and add, so the reader can choose.
      const left = fits.length ? idsAt(fits[0]) : [];
      const adds = left.filter((id) => !known.includes(id));
      const fixed = fixes.filter((a) => !left.includes(a.id)).length;
      return { tradeOff: adds.length > 0 && fixed > 0 && !left.some((id) => id.startsWith('MAL-'))
        && tradeOffText(fits[0], fixed, `add ${adds.length} (${firstThree(adds)})`) };
    }

    const candidates = [];
    for (let u of valid) {
      const asked = u;
      let all = advisories.filter((a) => a.package === u.name && a.version === u.target);
      const added = () => all.filter((a) => !asked.open?.includes(a.id));
      let hits = added();
      for (let hop = 0; hits.length && hop < MAX_HOPS; hop++) {
        // The lowest version past every advisory on this one; one with no fix ends the search.
        const next = hits.every((a) => VERSION.test(a.fixed) && line(a.fixed) === line(u.target) && compare(a.fixed, u.target) > 0)
          && hits.map((a) => a.fixed).sort(compare).at(-1);
        if (!next) break;
        u = { ...u, target: next };
        all = await lookupAdvisories([{ name: u.name, version: next }], osv);
        hits = added();
      }
      if (asked.open) u = { ...u, open: all.map((a) => a.id) };
      const own = hits.length && `the target has its own advisory, ${hits[0].id}`;
      if (own) u = asked;
      if (own && !asked.fixes?.length) { drop(u, own); continue; }
      if (u.target !== asked.target && skip.has(`${u.name}@${u.target}`)) { drop(u, 'closed'); continue; }
      let times;
      try { times = await publishDates(u.name); }
      catch (e) {
        const code = codeOf(e);
        if (code === 'E401' || code === 'E403') { drop(u, own || REFUSED); continue; }
        if (code !== 'E404') throw e;
        times = {};
      }
      if (!Object.hasOwn(times, u.target)) drop(u, own || 'not published in the registry');
      else if (own || new Date(times[u.target]) > cutoff) {
        const instead = await older(asked, times);
        if (instead.target) candidates.push({ ...asked, ...instead });
        else drop(u, (own && instead.tradeOff) || own || `published less than ${days} days ago`);
      }
      else candidates.push(u);
    }

    // A spec with an upgrade's version, in the style it had. Other styles are left as they are.
    const restyled = (spec, target) => (STYLE.test(spec) ? `${STYLE.exec(spec)[1] ?? ''}${target}` : spec);
    const versionsIn = async (name, range) => {
      const { stdout } = await npm(['view', `${name}@${range}`, 'version', '--json']);
      return [json(stdout || '[]', 'npm view')].flat();
    };
    const allows = async (name, range, target) => (await versionsIn(name, range)).includes(target);
    const peers = new Map(); // upgrade name -> the peer range kept, and whether devDependencies names it too

    const formatted = (manifest, text) => {
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      const indent = /^[ \t]+/m.exec(text)?.[0];
      return `${JSON.stringify(manifest, null, indent).replaceAll('\n', eol)}${text.endsWith('\n') ? eol : ''}`;
    };

    // The versions of a package that may be used, from the installed one up on the same major, lowest first.
    const usable = new Map();
    async function versionsFrom(name, installed) {
      const key = `${name}@^${installed}`;
      if (!usable.has(key)) {
        const { stdout } = await npm(['view', key, 'version', 'peerDependencies', '--json']);
        const times = await publishDates(name);
        // npm gives plain version strings when no version has a peer dependency.
        usable.set(key, [json(stdout || '[]', 'npm view')].flat().map((v) => (typeof v === 'string' ? { version: v } : v))
          .filter(({ version: v }) => new Date(times[v]) <= cutoff)
          .sort((a, b) => compare(a.version, b.version)));
      }
      return usable.get(key);
    }

    // The reason with the installed packages that hold the upgrade back, from the lockfile. Text only: it is added once
    // the upgrade is already left out. Anything that cannot be read safely keeps the plain reason.
    async function withHolders({ name, target }, reason) {
      const peers = reason === REASONS.ERESOLVE;
      if (!peers && reason !== PARENT) return reason;
      try {
        const packages = json(project.files[LOCK], LOCK).packages;
        const own = new Set(manifests.flatMap((f) => specs(json(project.files[f], f)).map(([n]) => n)));
        const refuses = async (of, range, version) => RANGE.test(range)
          && (VERSION.test(range) ? range !== version : !await allows(of, range, version));
        const older = new Map(sameLine(packages, name, target).filter((c) => compare(c.version, target) < 0).map((c) => [c.key, c.version]));
        const found = new Map(); // text -> whether the project itself asks for that package
        for (const [key, e] of Object.entries(packages)) {
          const parent = nameAt(key, e);
          const range = peers ? e.peerDependencies?.[name] : e.optionalDependencies?.[name] ?? e.dependencies?.[name];
          if (!range || !key.includes('node_modules/') || !NAME.test(parent) || !VERSION.test(e.version)) continue;
          // The copy this package loads: its own, or the nearest one above it. A peer is never its own.
          let at = peers ? key.slice(0, key.lastIndexOf('node_modules/')) : `${key}/`;
          while (at && !packages[`${at}node_modules/${name}`]) at = at.slice(0, Math.max(0, at.lastIndexOf('node_modules/')));
          const installed = older.get(`${at}node_modules/${name}`);
          if (!installed || !await refuses(name, range, target) || (peers && await refuses(name, range, installed))) continue;
          const yours = own.has(parent) && key.split('node_modules/').length === 2;
          // One of yours that has a newer version for the target was free to move along (addFamily): it holds nothing back.
          if (peers && yours) {
            let free = false;
            for (const v of await versionsFrom(parent, e.version)) {
              const r = v.peerDependencies?.[name];
              free ||= !r || r === target || (!VERSION.test(r) && await allows(name, r, target));
            }
            if (free) continue;
          }
          const text = `${parent} ${e.version}${yours ? ' (in your package.json)' : ''} asks for ${name} ${range}`;
          found.set(text, yours);
        }
        const now = older.get(`node_modules/${name}`);
        if (peers && now) {
          // Asked for this one version: for several, npm shows no peers at all when the first version has none.
          const { stdout } = await npm(['view', `${name}@${target}`, 'peerDependencies', '--json']);
          for (const [peer, range] of Object.entries(viewed(stdout || '{}'))) {
            const has = packages[`node_modules/${peer}`]?.version;
            if (range === packages[`node_modules/${name}`].peerDependencies?.[peer] || !NAME.test(peer) || !VERSION.test(has)) continue;
            if (await refuses(peer, range, has)) found.set(`${name} ${target} asks for ${peer} ${range}, and ${has} is installed`, true);
          }
        }
        if (!found.size) return reason;
        const texts = [...found].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([text]) => text);
        return `${reason}: ${texts.slice(0, 2).join('; ')}${texts.length > 2 ? `; +${texts.length - 2} more` : ''}`;
      } catch {
        return reason;
      }
    }

    const alongWith = new Map(); // upgrade name -> the packages that had to move with it
    // Packages that need each other at matching versions, as Angular's do, cannot move one at a time. Every direct
    // dependency whose peer range stops fitting, in either direction, moves to its lowest version that fits.
    // ponytail: only plain entries and copies at the top of node_modules; add workspace copies and peer entries if asked for.
    async function addFamily({ name: first, target }) {
      const packages = packagesNow();
      const at = (name) => packages[`node_modules/${name}`]?.version;
      if (!at(first)) return REASONS.ERESOLVE;
      const direct = new Set(manifests.flatMap((f) => specs(manifestOf(f)).map(([n]) => n)));
      const fits = async (name, range, version) => range === undefined || range === version
        || (!VERSION.test(range) && await allows(name, range, version));
      const moves = new Map([[first, target]]);
      for (const [name, version] of moves) { // also visits the ones added on the way
        const needs = (await versionsFrom(name, at(name))).find((v) => v.version === version)?.peerDependencies ?? {};
        for (const other of direct) {
          if (!at(other) || moves.has(other)) continue;
          const matches = async (v, peers) => await fits(name, peers?.[name], version) && await fits(other, needs[other], v);
          if (await matches(at(other), packages[`node_modules/${other}`].peerDependencies)) continue;
          for (const v of await versionsFrom(other, at(other))) {
            if (!skip.has(`${other}@${v.version}`) && await matches(v.version, v.peerDependencies)) { moves.set(other, v.version); break; }
          }
          if (!moves.has(other)) return REASONS.ERESOLVE;
        }
      }
      if (moves.size === 1) return REASONS.ERESOLVE; // nothing else has to move, so a retry would end the same way
      const pinned = {}, written = {};
      for (const file of manifests) {
        const text = readFileSync(join(work, file), 'utf8');
        const exact = manifestOf(file), styled = manifestOf(file);
        const mine = SECTIONS.flatMap((s) => Object.keys(exact[s] ?? {}).filter((n) => moves.has(n)).map((n) => [s, n]));
        if (!mine.length) continue;
        if (mine.some(([s, n]) => s === 'peerDependencies' || exact[s][n].startsWith('npm:') || packages[`${dirname(file)}/node_modules/${n}`])) return REASONS.ERESOLVE;
        for (const [s, n] of mine) {
          styled[s][n] = restyled(exact[s][n], moves.get(n));
          exact[s][n] = moves.get(n);
        }
        pinned[file] = formatted(exact, text);
        written[file] = mine.some(([s, n]) => styled[s][n] !== manifestOf(file)[s][n]) ? formatted(styled, text) : text;
      }
      // Exact first, or npm would take the newest version each range allows.
      for (const files of [pinned, written]) {
        put(files);
        await npm(['install', ...resolving]);
      }
      const now = packagesNow();
      if ([...moves].some(([n, v]) => now[`node_modules/${n}`]?.version !== v)) return REASONS.ERESOLVE;
      moves.delete(first);
      alongWith.set(first, [...moves].map(([name, to]) => ({ name, from: at(name), to })));
      return null;
    }

    // npm refuses to change a direct dependency that also has an override (EOVERRIDE). When both lines allow the target
    // as written, only the lockfile has to move: set both to the target, install, and put package.json back.
    async function besideOverride({ name, target }, declared, before) {
      const packages = json(before[LOCK], LOCK).packages;
      const manifest = json(before['package.json'], 'package.json');
      const entries = overridesOf(manifest.overrides, name).filter(({ path }) => path.length === 1 || (path.length === 2 && path[1] === '.'));
      const root = declared.find((d) => d.file === 'package.json');
      if (!root || !entries.length) return REASONS.EOVERRIDE;
      for (const { file, spec } of declared) {
        if (spec === target || (RANGE.test(spec) && !VERSION.test(spec) && await allows(name, spec, target))) continue;
        if (file !== 'package.json') return `${file} asks for "${spec}", which does not allow ${target}`;
        const named = entries.map(({ path, value }) => `${path.map((k) => `"${k}"`).join(' > ')}: ${JSON.stringify(value)}`).join(', ');
        return `package.json asks for "${spec}" and has the override ${named}; both lines would need to allow ${target}`;
      }
      for (const s of SECTIONS) if (manifest[s]?.[name] !== undefined) manifest[s][name] = target;
      for (const { path } of entries) path.slice(0, -1).reduce((o, k) => o[k], manifest.overrides)[path.at(-1)] = target;
      for (const files of [{ ...before, 'package.json': JSON.stringify(manifest) }, { 'package.json': before['package.json'] }]) {
        put(files);
        await npm(['install', ...resolving]);
      }
      put(Object.fromEntries(manifests.map((f) => [f, before[f]])));
      // The override also covers copies that other packages asked for: none may get older or change its major.
      const now = packagesNow();
      const worse = Object.entries(packages).some(([key, e]) => key.includes('node_modules/') && key !== `node_modules/${name}` && e.version && nameAt(key, e) === name
        && now[key]?.version && (line(now[key].version) !== line(e.version) || compare(now[key].version, e.version) < 0));
      return worse ? REASONS.EOVERRIDE : null;
    }

    async function addDirect({ name, target }) {
      const declared = [];
      const packages = packagesNow();
      const before = current();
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
        // The one major upgrade a PR of its own asks for is the exception.
        if (!now || line(now) === line(target) || (major && compare(now, target) < 0)) declared.push({ file, spec, manifest, now });
      }
      // "sv": "npm:semver@^7" installs semver under another name, or another package under this one.
      const alias = (spec) => String(spec).startsWith('npm:');
      if (declared.some((d) => alias(d.spec))
        || (!declared.length && manifests.some((f) => specs(manifestOf(f)).some(([, spec]) => String(spec).startsWith(`npm:${name}@`))))) {
        return 'aliases are not supported yet';
      }
      if (!declared.length) return 'not a direct dependency of this project';
      // A peer range is what the project's users may install, so it is never rewritten. devDependencies
      // override it for npm here, so beside those alone it only has to be told when it allows the installed version or older.
      let kept;
      for (const { manifest, now } of declared) {
        const range = manifest.peerDependencies?.[name];
        if (range === undefined) continue;
        const others = SECTIONS.filter((s) => s !== 'peerDependencies' && manifest[s]?.[name] !== undefined);
        if (others.length === 1 && others[0] === 'devDependencies') {
          if (!kept && now && RANGE.test(range) && (await versionsIn(name, range)).some((v) => line(v) === line(now) && compare(v, now) <= 0)) kept = { peerRange: range, peerDev: true };
          continue;
        }
        if (!await allows(name, range, target)) return `the peerDependencies range "${range}" does not allow ${target}`;
        if (!others.length) kept = { peerRange: range };
      }
      // Other styles (^7, 7.x, latest, >=7.3.7 <8) stay as written: pin the target, put package.json back
      // and let npm say whether the lockfile may keep it.
      const restore = {};
      try {
        for (const { file, spec, manifest } of declared) {
          // A major needs a new range: ^7 or 7.x becomes ^8.0.0, unless what is written allows the target already.
          const moves = major && !STYLE.test(spec) && RANGE.test(spec) && !await allows(name, spec, target);
          const style = moves ? '^' : STYLE.exec(spec)?.[1];
          const text = readFileSync(join(work, file), 'utf8');
          const sections = SECTIONS.filter((s) => manifest[s]?.[name] !== undefined);
          // `npm install name@version` moves the entry into one section, or rewrites a lone peer range:
          // package.json is then written from the original instead.
          if (sections.length > 1 || sections[0] === 'peerDependencies') {
            for (const s of sections) if (s !== 'peerDependencies') manifest[s][name] = moves ? `^${target}` : restyled(manifest[s][name], target);
            restore[file] = formatted(manifest, text);
          } else if (!moves && !STYLE.test(spec)) restore[file] = text;
          if (project.folders.has(dirname(file))) {
            // npm cannot save into a linked folder. The exact version comes first, so the range cannot pick a newer one.
            const exact = manifestOf(file);
            for (const s of sections) if (s !== 'peerDependencies' || sections.length === 1) exact[s][name] = target;
            for (const s of sections) if (s !== 'peerDependencies') manifest[s][name] = moves ? `^${target}` : restyled(manifest[s][name], target);
            for (const content of new Set([formatted(exact, text), restore[file] ?? formatted(manifest, text)])) {
              put({ [file]: content });
              await npm(['install', ...resolving]);
            }
            continue;
          }
          const workspace = dirname(file) === '.' ? [] : [`--workspace=${dirname(file)}`];
          await npm(['install', `${name}@${target}`, ...(style ? [`--save-prefix=${style}`] : ['--save-exact']), '--save=true', ...workspace, ...resolving]);
        }
        if (Object.keys(restore).length) {
          put(restore);
          await npm(['install', ...resolving]);
        }
      } catch (e) {
        if (codeOf(e) !== 'EOVERRIDE') throw e;
        const reason = await besideOverride({ name, target }, declared, before);
        if (reason) return reason;
      }
      const updated = packagesNow();
      const got = declared.every(({ file }) => installed(file, updated) === target);
      if (got) {
        if (kept) peers.set(name, kept);
        return null;
      }
      const asWritten = declared.find((d) => !STYLE.test(d.spec));
      return asWritten ? `${KEEP_STYLE} "${asWritten.spec}"` : 'npm did not install the target version';
    }

    async function updateTransitive({ name, target }) {
      // Read from the project's own lockfile, so an upgrade before this one does not change the answer.
      const packages = original;
      const old = sameLine(packages, name, target).filter((c) => compare(c.version, target) < 0);
      if (old.length && old.every((c) => c.inside)) {
        const names = [...new Set(old.map((c) => c.inside))].join(', ');
        return `it is bundled inside ${names}, so ${names} has to be upgraded`;
      }
      const kept = manifests.map((f) => [f, readFileSync(join(work, f), 'utf8')]);
      const lock = current()[LOCK];
      // npm updates a copy installed under another name only when it is asked for by that name.
      const installedAs = Object.entries(packages).filter(([key, e]) => key.includes('node_modules/') && nameAt(key, e) === name)
        .map(([key]) => key.split('node_modules/').at(-1)).filter((as) => NAME.test(as) && !as.startsWith('-'));
      const reached = async () => {
        if (tools) await tools.update(name);
        else {
          // `npm update` also moves a copy on another major, which this upgrade is not about. So with one installed, take
          // only the old copies out of the lockfile, with what is inside them, and let npm fill those in again.
          const locked = json(lock, LOCK);
          const copies = Object.entries(locked.packages).filter(([key, e]) => key.includes('node_modules/') && nameAt(key, e) === name && e.version);
          if (copies.some(([, e]) => line(e.version) !== line(target))) {
            const gone = sameLine(locked.packages, name, target).filter((c) => !c.inside && compare(c.version, target) < 0).map((c) => c.key);
            locked.packages = Object.fromEntries(Object.entries(locked.packages).filter(([key]) => !gone.some((at) => key === at || key.startsWith(`${at}/`))));
            put({ [LOCK]: JSON.stringify(locked, null, 2) });
            await npm(['install', ...resolving]);
          } else await npm(['update', ...new Set([name, ...installedAs]), ...resolving]);
        }
        put(Object.fromEntries(kept)); // a transitive update changes the lockfile only
        const same = sameLine(packagesNow(), name, target).filter((c) => !c.inside);
        return same.length > 0 && same.every((c) => compare(c.version, target) >= 0);
      };
      if (await reached()) return null;
      // A copy a parent pins stays, and the PR names it. The rest count if fewer old ones are left and none got older.
      const now = sameLine(packagesNow(), name, target);
      if (now.filter((c) => compare(c.version, target) < 0).length < old.length
        && now.every((c) => (packages[c.key]?.version ? compare(c.version, packages[c.key].version) >= 0 : !tools || compare(c.version, target) >= 0))) return null;
      if (tools) return PARENT;

      // An override is the cause only if the update gets there without it, or, when a parent's own range is too
      // old as well, with the override set to the target. The probe's files are never kept: a reason is
      // returned, and apply() puts the lockfile back.
      const manifest = json(kept.find(([f]) => f === 'package.json')[1], 'package.json');
      const entries = overridesOf(manifest.overrides, name);
      const reachedWith = (changed, value) => { // no value: without those entries
        const copy = structuredClone(manifest);
        for (const { path } of changed) path.slice(0, -1).reduce((o, k) => o[k], copy.overrides)[path.at(-1)] = value;
        put({ 'package.json': JSON.stringify(copy), [LOCK]: lock });
        // It does not resolve like this: the target conflicts with a direct dependency, or the entry stands in for a
        // version that is no longer published.
        return reached().catch((e) => {
          if (Object.hasOwn(REASONS, codeOf(e))) return false;
          throw e;
        });
      };
      for (const value of [undefined, target]) {
        if (!entries.length || !await reachedWith(entries, value)) continue;
        const holding = [];
        for (const e of entries) if (entries.length === 1 || !await reachedWith(entries.filter((x) => x !== e), value)) holding.push(e);
        const named = holding.map(({ path, value }) => `${path.map((k) => `"${k}"`).join(' > ')}: ${JSON.stringify(value)}`).join(', ');
        if (named) return `the override ${named} in package.json holds it below the fixed version; it would need to allow ${target}`;
      }
      return PARENT;
    }

    // An explicit install of a version that breaks a peer range exits 0 with only a warning, and so
    // leaves a lockfile `npm ci` rejects. `npm ls` names those; each is compared by kind and folder.
    async function problems() {
      if (tools) return tools.problems();
      if (project.npmrc.some((l) => /^\s*(legacy-peer-deps|force)\s*=\s*true/.test(l))) return []; // the repo opted out
      const args = ['ls', '--all', '--json', '--package-lock-only'];
      return remember(args, inputs(), async () => {
        // ELSPROBLEMS is an answer, not a failure.
        const { stdout } = await npm(args).catch((e) => {
          if (!/code ELSPROBLEMS/.test(e.stderr)) throw e;
          return e;
        });
        // Without the temp folder, which is another one the next time this is asked.
        const here = [realpathSync(work), work];
        return (json(stdout, 'npm ls').problems ?? []).map((p) => here.reduce((s, at) => s.replaceAll(at, ''), p.replace(/ \S+@\S+ /, ' ')));
      });
    }
    let known;

    // Packages an upgrade brings in are checked like its target. OSV is asked about each name and version once.
    const pairsIn = (packages) => Object.entries(packages)
      .filter(([key, e]) => key.includes('node_modules/') && e.version).map(([key, e]) => ({ name: nameAt(key, e), version: e.version }));
    const asked = new Map(); // name@version -> its advisories
    async function advisoriesOf(pairs) {
      const fresh = [...new Map(pairs.map((p) => [`${p.name}@${p.version}`, p])).entries()].filter(([id]) => !asked.has(id));
      const found = fresh.length ? await lookupAdvisories(fresh.map(([, p]) => p), osv) : [];
      for (const [id, p] of fresh) asked.set(id, found.filter((a) => a.package === p.name && a.version === p.version));
      return pairs.flatMap((p) => asked.get(`${p.name}@${p.version}`));
    }
    const choices = new Map(); // upgrade -> what it would fix and bring in; the reason itself keeps its BRINGS_IN start
    async function broughtIn(u, packagesBefore) {
      const had = new Set(pairsIn(packagesBefore).map((p) => `${p.name}@${p.version}`));
      const hits = await advisoriesOf(pairsIn(packagesNow())
        .filter((p) => !had.has(`${p.name}@${p.version}`) && !(p.name === u.name && p.version === u.target)));
      if (!hits.length) return undefined;
      // An advisory the project already had is not something this upgrade adds.
      const names = new Set(hits.map((a) => a.package));
      const old = new Set((await advisoriesOf(pairsIn(original).filter((p) => names.has(p.name)))).map((a) => `${a.package} ${a.id}`));
      const added = hits.filter((a) => !old.has(`${a.package} ${a.id}`));
      if (!added.length) return undefined;
      const fixed = new Set(u.fixes?.map((a) => a.id).filter((id) => !u.open?.includes(id))).size;
      if (fixed && !added.some((a) => a.severity === 'MALWARE')) {
        const ids = new Map(); // "name version" -> its new advisories
        for (const a of added) {
          const of = `${a.package} ${a.version}`;
          ids.set(of, (ids.get(of) ?? new Set()).add(a.id));
        }
        const each = [...ids].map(([of, list]) => [of, firstThree([...list])]);
        choices.set(u, tradeOffText(u.target, fixed, `bring in ${each.length === 1
          ? `${each[0][0]}, which has ${each[0][1]}` : firstThree(each.map(([of, list]) => `${of} (${list})`))}`));
      }
      const [bad] = added;
      return `${BRINGS_IN} ${bad.package} ${bad.version}, which has the advisory ${bad.id}`;
    }

    // Higher versions of the same major to try instead, newest first. None has an advisory the target does not have.
    async function later(u) {
      const higher = (await versionsFrom(u.name, u.target)).map((v) => v.version).filter((v) => compare(v, u.target) > 0).reverse();
      const found = await advisoriesOf(higher.map((version) => ({ name: u.name, version })));
      const idsAt = (v) => found.filter((a) => a.version === v).map((a) => a.id);
      return higher.filter((v) => idsAt(v).every((id) => u.open?.includes(id))).slice(0, LATER_TRIES)
        .map((target) => ({ ...u, target, ...(u.open && { open: idsAt(target) }) }));
    }

    // Some npm versions (11.6.2, in Node 24.13.0) drop an optional package from the lockfile while another entry still
    // needs it, and a newer `npm ci` rejects that. Puts those back as they were; false when there are none.
    function putBack(packagesBefore) {
      const text = current()[LOCK];
      const lock = json(text, LOCK);
      const needed = new Set(Object.values(lock.packages).flatMap((e) => Object.keys(e.dependencies ?? {})));
      const lost = Object.entries(packagesBefore)
        .filter(([key, e]) => e.optional && !Object.hasOwn(lock.packages, key) && needed.has(key.split('node_modules/').at(-1)));
      if (!lost.length) return false;
      lock.packages = Object.fromEntries([...Object.entries(lock.packages), ...lost].sort(([a], [b]) => a.localeCompare(b, 'en')));
      put({ [LOCK]: formatted(lock, text) });
      return true;
    }

    // Undefined or null when the upgrade is in place, else why not.
    async function attempt(how, u, packagesBefore) {
      try {
        const reason = await how(u);
        if (reason) return reason;
        if (tools ? tools.outside() : project.outsideRegistry(packagesNow()) !== undefined) return REASONS.EALLOWGIT;
        const broken = async () => (await problems()).some((p) => !known.has(p));
        if (await broken() && !(!tools && putBack(packagesBefore) && !await broken())) return REASONS.ERESOLVE;
        return await broughtIn(u, packagesBefore);
      } catch (e) {
        // Older npm has no --allow-git: it fails trying to spawn the git that is not there.
        const code = tools ? tools.codeOf(e) : e.stderr?.includes(noGit) ? 'EALLOWGIT' : codeOf(e);
        if (!Object.hasOwn(REASONS, code)) throw e;
        return typeof REASONS[code] === 'function' ? REASONS[code](days) : REASONS[code];
      }
    }

    // One at a time, in order; a failing one is undone and reported. Only the first pass may move a target:
    // the smaller sets after it must hold the versions the PR names.
    // `start` is one of its steps: the files after the first upgrades, so those are not resolved again.
    async function apply(asked, mayMove = false, start) {
      const list = [...asked];
      put(start?.state ?? project.files);
      known ??= new Set(await problems());
      const reasons = new Map(), steps = [];
      let short = false;
      for (let [i, u] of list.entries()) {
        // Half of the time is for the smaller sets. Better a PR with some of the upgrades than none.
        if (mayMove && steps.length && Date.now() > began + (deadline - began) / 2) {
          short = true;
          reasons.set(u, `not checked: ${LATE}`);
          continue;
        }
        const before = current(), packages = packagesNow();
        let reason = await attempt(u.direct ? (tools?.addDirect ?? addDirect) : updateTransitive, u, packages);
        if (u.direct && !tools && (reason === REASONS.ERESOLVE || reason?.startsWith(KEEP_STYLE)) && await installs()) {
          put(before);
          // An extra try: when it cannot even ask the registry, the first reason still stands.
          if (!await attempt(addFamily, u, packages).catch(unlessLate(reason))) reason = null;
        }
        if (mayMove && u.direct && !tools && reason?.startsWith(BRINGS_IN)) {
          // Extra tries too: a failure to ask leaves the first reason.
          for (const next of await later(u).catch(unlessLate([]))) {
            put(before);
            if (await attempt(addDirect, next, packages).catch(unlessLate(reason))) continue;
            list[i] = u = next;
            reason = skip.has(`${u.name}@${u.target}`) ? 'closed' : null;
            break;
          }
        }
        if (reason) { put(before); reasons.set(u, (reason.startsWith(BRINGS_IN) && choices.get(u)) || reason); }
        else if (mayMove) steps.push({ last: u, state: current() });
      }
      // One that failed alone can still have been brought to its target by an upgrade after it.
      const packages = packagesNow();
      const inPlace = (pkgs, u) => sameLine(pkgs, u.name, u.target).length && !olderCopies(pkgs, u.name, u.target).length;
      const brought = [...reasons.keys()].filter((u) => inPlace(packages, u));
      for (const u of brought) reasons.delete(u);
      const applied = list.filter((u) => !reasons.has(u)), failed = [...reasons];
      return { applied, failed, files: changed(current()), steps: brought.length ? [] : steps, short };
    }
    const changed = (state) => Object.fromEntries(Object.entries(state)
      .filter(([file, content]) => content !== project.files[file])
      .map(([file, content]) => [join(project.prefix, file).split(sep).join('/'), content]));

    // A project locked with --legacy-peer-deps and no .npmrc fails every upgrade; no upgrade is to blame.
    let clean;
    async function installs() {
      if (clean === undefined) {
        put(project.files);
        clean = await npm(['ci', '--dry-run']).then(() => true, (e) => unlessLate(!/npm (?:error|ERR!) code ERESOLVE/.test(e.stderr))(e));
      }
      return clean;
    }

    let from = Date.now();
    const whole = await apply(candidates, true);
    let longest = Date.now() - from;
    if (!tools && whole.failed.some(([, reason]) => reason === REASONS.ERESOLVE) && !await installs()) {
      return blockedBy(LEGACY, dropped);
    }
    for (const [u, reason] of whole.failed) drop(u, await withHolders(u, reason));
    put(project.files);
    put(Object.fromEntries(Object.entries(whole.files).map(([f, c]) => [relative(project.prefix, f), c])));
    const upgraded = whole.applied.map((u) => ({
      name: u.name, target: u.target, direct: u.direct, ...(u.open && { open: u.open }), ...(u.late && { late: u.late }),
      ...peers.get(u.name),
      ...(alongWith.has(u.name) && { along: alongWith.get(u.name) }),
      // Older copies on the same major that this upgrade did not reach.
      remaining: olderCopies(packagesNow(), u.name, u.target),
    }));

    if (wholeOnly) return { upgraded, group: whole.files, leaveOneOut: [], dropped };
    const { applied: all } = whole;
    const without = all.map((out) => ({ without: out.name, tried: all.filter((u) => u !== out) }));
    const alone = all.map((only) => ({ tried: [only] }));
    // With more than three, try.sh halves the set to find the bad one: the first two, the first three and so on cost nothing
    // here. Then the quickest sets first, because the time can run out: without a late upgrade, few are resolved again.
    const many = all.length > 3;
    // Two bad upgrades fail every set without one, so with few each upgrade alone comes last, in the order given.
    const sets = many ? [...alone, ...without.reverse()] : [...(all.length > 1 ? without : []), ...(all.length > 2 ? alone : [])];
    const leaveOneOut = [];
    // ponytail: every set holds its whole lockfile; store differences if plans with a big lockfile lose sets to this limit.
    let room = MAX_SETS;
    const keep = (set) => {
      room -= Object.values(set.files).reduce((sum, content) => sum + content.length, 0);
      if (room >= 0) leaveOneOut.push(set);
    };
    if (many) {
      for (const { last, state } of whole.steps) {
        const includes = all.slice(0, all.indexOf(last) + 1).map((u) => u.name);
        if (includes.length > 1 && includes.length < all.length - 1) keep({ includes, files: changed(state) });
      }
    }
    let late = false;
    for (const { tried, ...set } of sets) {
      if (late || room < 0) break;
      from = Date.now();
      late = deadline - from < longest;
      if (late) break;
      try {
        const at = many && set.without ? all.findIndex((u) => u.name === set.without) : 0;
        const start = at ? whole.steps.find((s) => s.last === all[at - 1]) : undefined;
        const { applied, files } = await apply(start ? tried.slice(at) : tried, false, start);
        keep({ ...set, includes: [...(start ? tried.slice(0, at) : []), ...applied].map((u) => u.name), files });
      } catch (e) {
        if (!isLate(e)) throw e;
        late = true;
        break;
      }
      longest = Math.max(longest, Date.now() - from);
    }
    return { upgraded, group: whole.files, leaveOneOut, dropped, ...((late || whole.short) && { late: true }) };
  } finally {
    tools?.close?.();
    rmSync(temp, { recursive: true, force: true });
  }
}
