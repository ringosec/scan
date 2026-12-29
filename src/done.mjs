// Is the fix on this branch finished? Compares the files it changed with the commit the branch started from, runs the
// tests, and answers done, not done or needs a person. A wrong "done" is the worst answer, so doubt never gives one.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { LOCKS, parseJson } from './advisories.mjs';
import { lintOnly, testScript } from './fix/test-script.mjs';
import { branchStart } from './new-packages.mjs';
import { leftOut, notInstalled } from './tested.mjs';

const TEST = /(^|\/)(__tests__|tests?|specs?)\/.*\.[cm]?[jt]sx?$|(^|[./])(test|spec)\.[cm]?[jt]sx?$/;
const SNAPSHOT = /(^|\/)__snapshots__\/|\.snap(shot)?$/;
const SETTINGS = /(^|\/)(vite(st)?\.(config|workspace)\.[^/]+|(jest|playwright|cypress|ava)\.config\.[^/]+|karma\.conf\.[^/]+|\.mocharc[^/]*|\.taprc|bunfig\.toml)$/;
const OFF = /\b(?:describe|it|test)\.(?:skip|only|todo)\b|\bx(?:it|describe)\(/;
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const manifest = (dir) => { try { return parseJson(read(join(dir, 'package.json'))) ?? {}; } catch { return {}; } };
const settings = ({ jest, mocha, ava, vitest, tap }) => JSON.stringify([jest, mocha, ava, vitest, tap]);
const own = ({ pretest, test, posttest }) => JSON.stringify([pretest, test, posttest]);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What only `before` has and what only `after` has: each key takes out one pair, the exact keys first. */
function difference(before, after, ...keys) {
  for (const key of keys) {
    const left = [...after];
    before = before.filter((b) => { const i = left.findIndex((a) => key(a) === key(b)); if (i >= 0) left.splice(i, 1); return i < 0; });
    after = left;
  }
  return { gone: before, added: after };
}

/** `code(dir, which, only)` and `dependencies(dir)` are the checks of `ringosec scan`. */
export async function done(dir, base, { code, dependencies, test }) {
  // Set inside a git hook: they would point the checkout below at the user's own index.
  for (const name of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_PREFIX']) delete process.env[name];
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 29 });
  const list = (...args) => git(...args).split('\0').filter(Boolean);
  const start = branchStart(dir, base);
  const inTree = list('ls-files', '-z', '--others', '--exclude-standard');
  // ponytail: only changed files are scanned, so a finding that a changed import causes in another file is not seen; the full scan in CI sees it.
  const changed = new Set([...list('diff', '--name-only', '--no-renames', '--relative', '-z', start, '--', '.'), ...inTree]);
  // With a slash at the end, the engine cuts one letter too many off each path of the start commit.
  const prefix = git('rev-parse', '--show-prefix').replace(/\/?\n$/, '');
  const outside = prefix ? [...new Set([...list('diff', '--name-only', '--no-renames', '--no-relative', '-z', start), ...list('ls-files', '-z', '--others', '--exclude-standard', '--full-name', ':/')])]
    .filter((f) => !f.startsWith(`${prefix}/`)) : [];
  const others = `${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ` and ${outside.length - 3} more` : ''} changed outside this folder`;
  const atTop = 'run `ringosec done` at the top of the repo';
  if (!changed.size) return { verdict: 'not done', why: 'no finding is gone', next: outside.length ? `${others}: ${atTop}` : 'nothing has changed yet', gone: [], added: [] };
  const top = mkdtempSync(join(realpathSync(tmpdir()), 'ringosec-done-'));
  try {
    git('-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', join(top, 'base'), start);
    const old = join(top, 'base', prefix);
    const only = (at) => [...changed].filter((f) => isFile(join(at, f)));
    const folders = [...new Set([...changed].filter((f) => LOCKS.includes(basename(f))).map((f) => dirname(f)))];
    // A folder without a lockfile and a package.json has no packages.
    const packages = async (at, folder) => (['package.json', ...LOCKS].some((f) => existsSync(join(at, folder, f)))
      ? dependencies(join(at, folder)) : { ran: true, advisories: [] });
    const [was, now, ...looked] = await Promise.all([
      existsSync(old) ? code(old, [], only(old)) : { ran: true, findings: [], unparsed: [], crashes: [], suppressed: 0 },
      code(dir, ['--cached', '--others', '--exclude-standard'], only(dir)),
      ...folders.flatMap((f) => [packages(old, f), packages(dir, f)]),
    ]);

    const failed = [was, now, ...looked].find((r) => !r.ran || r.unread) ?? [was, now].find((r) => r.crashes.length);
    if (failed) return { verdict: 'not checked', why: failed.error ?? failed.unread?.[0].error ?? `a rule crashed on ${failed.crashes[0].file}`, next: 'run it again', gone: [], added: [] };

    const lines = new Map();
    const text = (at) => (f) => {
      const path = join(at, f.file);
      if (!lines.has(path)) lines.set(path, read(path).split('\n'));
      return { ...f, text: (lines.get(path)[f.line - 1] ?? '').trim() };
    };
    // Lines move, so a finding is the same one by its file, rule and message; in another file, by its rule and its line of code.
    const found = difference(was.findings.map(text(old)), now.findings.map(text(dir)),
      (f) => JSON.stringify([f.file, f.rule, f.message, f.text]), (f) => JSON.stringify([f.file, f.rule, f.message]), (f) => JSON.stringify([f.rule, f.text]));
    const advisories = (n) => folders.flatMap((folder, i) => [...new Map(looked[2 * i + n].advisories.map((a) => [`${a.package} ${a.id}`, { folder, package: a.package, version: a.version, id: a.id }])).values()]);
    const known = difference(advisories(0), advisories(1), (a) => JSON.stringify([a.folder, a.package, a.id]));
    const gone = [...found.gone, ...known.gone], added = [...found.added, ...known.added];
    const answer = (verdict, why, next, more) => ({ verdict, why, next, gone, added, ...more });

    const broken = now.unparsed.find((u) => !was.unparsed.some((w) => w.file === u.file));
    if (broken) return answer('not done', `${broken.file} cannot be read: line ${broken.line}, ${broken.error}`, 'fix the syntax');
    if (added.length) return answer('not done', `this change adds ${count(added.length, 'finding')}`, 'fix what is new, below');
    if (!gone.length) return answer('not done', 'no finding is gone', 'the change does not remove the finding; run `ringosec scan` to see it');

    const stale = notInstalled(old, dir, [...changed].filter((f) => LOCKS.includes(basename(f))), join(top, 'installed'));
    if (stale) return answer('not done', stale.why, stale.next);

    const person = [];
    if (now.suppressed > was.suppressed) person.push('a comment turns a finding off instead of fixing it');
    const scanned = new Set(now.list);
    for (const f of found.gone) {
      if (isFile(join(dir, f.file)) && !scanned.has(f.file)) person.push(`${f.file} is no longer scanned`);
      else if (!isFile(join(dir, f.file)) && f.text) {
        const copy = [...changed].find((c) => isFile(join(dir, c)) && read(join(dir, c)).includes(f.text));
        if (copy) person.push(`the code of ${f.file} is now in ${copy}, which is not scanned`);
      }
    }
    const offs = (path) => read(path).split(new RegExp(OFF, 'g')).length;
    // Files that lost or changed a line, white space aside. A file git cannot compare line by line shows "-" and counts too.
    const lost = new Set(list('diff', '--numstat', '--no-ext-diff', '--no-textconv', '--minimal', '-w', '--ignore-blank-lines', '--no-renames', '--relative', '-z', start, '--', '.')
      .map((row) => row.split('\t')).filter(([, minus]) => minus !== '0').map(([, , ...name]) => name.join('\t')));
    for (const f of changed) {
      if (SETTINGS.test(f)) person.push(`the test settings in ${f} changed`);
      else if (SNAPSHOT.test(f)) { if (isFile(join(old, f))) person.push(`the snapshot ${f} changed`); }
      else if (!TEST.test(f)) continue;
      else if (!isFile(join(dir, f))) person.push(`the test file ${f} is gone`);
      else if (offs(join(dir, f)) > offs(join(old, f))) person.push(`${f} now leaves tests out`);
      else if (lost.has(f)) person.push(`the test file ${f} lost or changed a line`);
    }
    const project = manifest(dir), before = manifest(old), script = project.scripts ?? {};
    if (settings(project) !== settings(before)) person.push('the test settings in package.json changed');
    const usable = test !== undefined || (testScript(script).why === '' && !lintOnly(script));
    if (test === undefined && own(script) !== own(before.scripts ?? {})) person.push('the test script in package.json is not the one the branch started from');
    if (!usable) person.push('there is no test script that proves the project still works; name one with --test "<command>"');
    else {
      const missed = test === undefined && leftOut(dir, [...changed]);
      if (missed) person.push(missed);
      const command = test ?? 'npm test';
      const r = spawnSync(command, { cwd: dir, shell: true, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
      if (r.status !== 0) return answer('not done', `the tests fail: ${command}`, `fix what this change broke, then run this again; if the same tests fail on ${start.slice(0, 12)} too, ask a person, and do not change other tests to get past this`, { output: `${r.stdout}${r.stderr}${r.error?.message ?? ''}`.trimEnd().split('\n').slice(-20) });
    }
    if (outside.length) return answer('needs a person', [...new Set([others, ...person])].join('; '), `${atTop}, which checks those files too${person.length ? ', and ask someone to look at the rest' : ''}`);
    if (person.length) return answer('needs a person', [...new Set(person)].join('; '), 'ask someone to look at that before this is called done');
    return answer('done', `${count(gone.length, 'finding')} gone, nothing new, and the tests pass`);
  } finally {
    rmSync(top, { recursive: true, force: true });
    try { git('worktree', 'prune'); } catch { /* git prunes it later */ }
  }
}
