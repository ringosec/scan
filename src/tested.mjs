// What did the tests of `ringosec done` really run on? A green run proves nothing when node_modules still holds the old
// package, or when it left out the workspace that changed.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { chooseLocks, parseJson, readLockfile, workspaceFiles } from './advisories.mjs';
import { lintOnly } from './fix/test-script.mjs';
import { membersOf } from './init.mjs';

const json = (path) => { try { return parseJson(readFileSync(path, 'utf8')) ?? {}; } catch { return {}; } };
const versionOf = (at) => String(json(join(at, 'package.json')).version ?? '').replace(/^[v=\s]+/, '');

function* copies(at) {
  const inside = (path) => { try { return readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(path, e.name)); } catch { return []; } };
  for (const path of inside(join(at, 'node_modules')).flatMap((p) => (basename(p).startsWith('@') ? inside(p) : [p]))) {
    yield path;
    yield* copies(path);
  }
}

function npm(old, now, file) {
  const was = json(join(old, file)).packages ?? {}, is = json(join(now, file)).packages ?? {};
  return [...new Set([...Object.keys(was), ...Object.keys(is)])].flatMap((key) => {
    const at = key.lastIndexOf('node_modules/'), before = was[key]?.version, entry = is[key], installed = versionOf(join(now, key));
    if (at < 0 || entry?.link || before === entry?.version) return [];
    const name = key.slice(at + 'node_modules/'.length);
    if (!entry) return installed && installed === before ? [`${name} ${before} is still installed, but ${file} no longer has it`] : [];
    // One for another platform is left out by npm, and that is right.
    if (!installed) return entry.optional || entry.devOptional ? [] : [`${file} has ${name} ${entry.version}, which is not installed`];
    return installed === entry.version ? [] : [`${file} has ${name} ${entry.version}, but ${installed} is installed`];
  });
}

// ponytail: a Yarn or pnpm lockfile does not say where a package goes or if this platform needs it, so only an old version
// that is still there counts. Yarn's `nodeLinker: pnpm` has only links in node_modules and is not looked at.
function others(old, now, file, temp) {
  const ids = (at) => { try { return new Set(readLockfile(at, { file }).packages.map((p) => `${p.name} ${p.version}`)); } catch { return new Set(); } };
  const is = ids(now), gone = [...ids(old)].filter((id) => !is.has(id));
  if (!gone.length) return [];
  let installed;
  if (file === 'pnpm-lock.yaml') {
    const current = join(now, 'node_modules/.pnpm/lock.yaml');
    if (!existsSync(current)) return [];
    mkdirSync(temp, { recursive: true });
    copyFileSync(current, join(temp, file));
    installed = ids(temp);
  } else {
    const folders = [now, ...workspaceFiles(now, json(join(now, 'package.json'))).map((f) => join(now, dirname(f)))];
    installed = new Set(folders.flatMap((f) => [...copies(f)]).map((at) => `${json(join(at, 'package.json')).name} ${versionOf(at)}`));
  }
  return gone.filter((id) => installed.has(id)).map((id) => `${id} is still installed, but ${file} no longer has it`);
}

/** The first package that a changed lockfile moved and node_modules did not follow, with the install command; or undefined. */
export function notInstalled(old, now, changed, temp) {
  for (const folder of new Set(changed.map((f) => dirname(f)))) {
    const at = join(now, folder);
    if (!existsSync(join(at, 'node_modules'))) continue; // Plug'n'Play, or installed somewhere else
    for (const file of chooseLocks(at).read.filter((f) => changed.includes(join(folder, f)))) {
      const tool = { 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn' }[file] ?? 'npm';
      const wrong = tool === 'npm' ? npm(join(old, folder), at, file) : others(join(old, folder), at, file, temp);
      if (wrong.length) return { why: `${wrong[0]}${wrong.length > 1 ? `, and ${wrong.length - 1} more like it` : ''}: the tests would not run on this change`, next: `run \`${tool} install\`${folder === '.' ? '' : ` in ${folder}`}, then run this again` };
    }
  }
}

const RUNNER = /^(jest|vitest|ava|mocha|tap)$/, TASK = /^(t|test)(:|$)/;
const CHOOSES = /^(-w|-F|-C|-p|--(workspace|filter|scope|prefix|cwd|dir|root|rootDir|project|projects|selectProjects)|workspace)$/;
const TAKES_VALUE = /^(-c|-r|-t|--(config|import|require|loader|reporter|reporters|environment|env-file|test-reporter|test-reporter-destination|test-concurrency|test-timeout|test-name-pattern|testNamePattern|testTimeout|maxWorkers|timeout))$/;
const ALL = /^(--workspaces|-ws|--recursive|workspaces|run-many|turbo|lerna)$/;
const LEAVES_OUT = /^--(exclude|ignore|from|testPathIgnorePatterns|no-private)(=|$)/;

// Does a path, a glob or a package name take in this one? `packages/*/x.test.js` takes in packages/a.
function covers(word, target) {
  const want = word.replace(/^(\.\.\.)?\{?(\.\/)?/, '').replace(/[\^}.\/]+$/, '').split('/');
  if (!want[0]) return /^\.\/?$/.test(word);
  for (const [i, part] of target.split('/').entries()) {
    if (i >= want.length || want[i] === '**') return true;
    if (!new RegExp(`^${want[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`).test(part)) return false;
  }
  return true;
}

// ponytail: reads the usual ways to start tests in a workspace, no shell. What it does not know counts as left out: a
// person then looks, or names the command with --test. It does not read the settings file of a test runner.
function reaches(scripts, member, name = 'test', seen = new Set()) {
  if (seen.has(name)) return false;
  seen.add(name);
  const takes = (word) => word.split(',').some((w) => covers(w, member.folder) || (!!member.name && covers(w, member.name)));
  return [`pre${name}`, name, `post${name}`].some((step) => {
    let here = false;
    return typeof scripts[step] === 'string' && scripts[step].split(/&&?|\|\|?|;|\n/).some((part) => {
      const words = (part.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map((w) => w.replace(/["']/g, ''));
      while (/^(\w+=.*|npx|cross-env)$/.test(words[0] ?? '')) words.shift();
      if (words[0] === 'cd') { here = (words[1] ?? '').replace(/^\.\/|\/$/g, '') === member.folder; return false; }
      if (!words.length || lintOnly({ test: part }) || words.some((w) => LEAVES_OUT.test(w))) return false;
      const chosen = words.flatMap((w, i) => (CHOOSES.test(w) ? [words[i + 1] ?? ''] : CHOOSES.test(w.split('=')[0]) ? [w.slice(w.indexOf('=') + 1)] : []));
      const node = words.includes('--test') ? words.indexOf('node') : -1;
      const runner = node >= 0 ? node : words.findIndex((w) => RUNNER.test(w));
      if (runner >= 0) {
        const files = words.slice(runner + 1).filter((w, i, rest) => !w.startsWith('-') && w !== 'run' && !TAKES_VALUE.test(rest[i - 1] ?? '') && !CHOOSES.test(rest[i - 1] ?? ''));
        if (here) return true;
        // Without a path these find every test below the root; mocha and tap look only in test/.
        return chosen.length || files.length ? [...chosen, ...files].some(takes) : !/^(mocha|tap)$/.test(words[runner]);
      }
      const tests = words.some((w) => TASK.test(w));
      if (chosen.length) return tests && chosen.some(takes);
      if (words.some((w) => ALL.test(w)) || (words[0] === 'pnpm' && words.includes('-r'))) return tests;
      if (!/^(npm|pnpm|yarn)$/.test(words[0])) return false;
      if (here) return tests;
      const called = words.slice(1).find((w) => !w.startsWith('-') && w !== 'run');
      return !!called && reaches(scripts, member, called, seen);
    });
  });
}

/** The workspaces with a changed file and tests of their own that `npm test` in `dir` does not run, as one sentence; or undefined. */
export function leftOut(dir, changed) {
  const root = json(join(dir, 'package.json'));
  const out = membersOf(dir, root).filter((m) => m.tests && changed.some((f) => f.startsWith(`${m.folder}/`)) && !reaches(root.scripts ?? {}, m)).map((m) => m.folder);
  if (!out.length) return undefined;
  // A folder name is text from the repo: only a plain one goes into a command to copy.
  const command = out.every((f) => /^[\w@.][\w@./-]*$/.test(f)) ? `npm test && npm test ${out.map((f) => `-w ${f}`).join(' ')}` : '<command>';
  return `\`npm test\` does not run the tests of ${out.join(', ')}, which changed; run those too with --test "${command}"`;
}
