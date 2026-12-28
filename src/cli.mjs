#!/usr/bin/env node
// ringosec scan [path]: code findings from the Action's engine, plus dependency advisories from OSV.
// ringosec were-we-hit [path]: known malware in any earlier version of the lockfiles, from git history (were-we-hit.mjs).
// ringosec init [path] [--fix]: write the workflow that runs the scan, on GitHub and other CI, or the weekly fix (init.mjs).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { LOCKS, RELOCK, chooseLocks, cleanFixes, lookupAdvisories, parseJson, proxyHint, readLockfiles } from './advisories.mjs';
import { rootAbove } from './fix/plan.mjs';
import { isMajor } from './fix/select.mjs';
import { done } from './done.mjs';
import { init, leaveDryRun, lockFolders, originBranch } from './init.mjs';
import { changedLockFolders, needsCommit, newPackages } from './new-packages.mjs';
import { advisorySarif, plain, toSarif, toUri } from './sarif.mjs';
import { hasWeeklyFix, heldBack, skippedText } from './summary.mjs';
import { PACKAGE, wereWeHit } from './were-we-hit.mjs';
import { wereWeHitOrg } from './were-we-hit-org.mjs';

const USAGE = `usage: ringosec scan [path] [--json] [--sarif <file>]
       ringosec new [path] [--base <ref>]
       ringosec done [path] [--base <ref>] [--test <command>] [--json]
       ringosec were-we-hit [path | --org <name>] [--package <name@version>]...
       ringosec init [path] [--fix]

Checks a git repository for security findings in its JS/TS files, and the packages in
its package-lock.json or npm-shrinkwrap.json (lockfileVersion 2 or 3), pnpm-lock.yaml
(lockfileVersion 9.0) or yarn.lock for advisories in OSV (https://osv.dev).

Your source code never leaves this machine. Package names and versions from the lockfile,
private ones included, are sent to OSV at api.osv.dev. No signup, no telemetry.

\`new\` lists the packages your branch adds to the lockfile since it left <ref>, or the
default branch of origin without --base, with their age and
advisories, and the packages it moves to a version with a known advisory. It prints nothing when
there are none. It also asks registry.npmjs.org for the age of each one it lists.

\`were-we-hit\` searches every version of those lockfiles in the git history of every branch on
this machine, fetched ones included, for known malware, also when it is gone by now. With
--package it searches for that exact version only, and sends nothing; repeat --package for more.
With --org it does this for every repo of a GitHub organization that your gh login can see, one
temporary clone at a time.

  --json          machine-readable output (schema/scan-v1.json)
  --sarif <file>  also write findings and advisories as SARIF 2.1.0, for GitHub's Security tab
  --version       the version of this command
  -h, --help      this text

exit status: 0 clean, 1 findings or advisories, 2 a check did not run or did not finish

init writes .github/workflows/ringosec.yml, which scans your code on every pull request. It commits
nothing, never overwrites a file and needs no token. On GitLab, Bitbucket and Azure it writes that
host's CI file; for Jenkins it prints a stage to add. With --fix it writes ringosec-fix.yml instead:
a weekly pull request with dependency upgrades, dry run on.`;

// The command itself was written wrong, so the usage helps. Any other error is its reason alone.
const wrong = (message) => Object.assign(new Error(message), { usage: true });
const COMMANDS = ['scan', 'new', 'done', 'were-we-hit', 'init'];
const OPTIONS = { base: { type: 'string' }, json: { type: 'boolean' }, test: { type: 'string' }, fix: { type: 'boolean' }, org: { type: 'string' }, package: { type: 'string', multiple: true }, sarif: { type: 'string' }, version: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
// Read without complaint: which answer a mistake gets depends on the command.
const typed = () => parseArgs({ allowPositionals: true, strict: false, options: OPTIONS });
// One command's line of the usage, or all of it when there is no such command.
const usageOf = (command) => (COMMANDS.includes(command) ? `usage: ${USAGE.split('\n').find((l) => l.includes(`ringosec ${command} `)).replace(/^(usage:)? */, '')}` : USAGE);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Names, messages and summaries come from the scanned repo and from OSV: no control characters.
const safe = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// which: the files git should list, only: those of them to scan; left out, every tracked file.
async function code(dir, which, only) {
  try {
    // Loaded here so that a broken install is reported, not thrown.
    const { listFiles, scan } = await import('./engine.mjs');
    const { files: list, skipped, folders, other, submodules } = listFiles(dir, which);
    const files = only ? list.filter((f) => only.includes(f)) : list;
    const r = await scan(dir, files);
    const findings = r.findings
      .map(({ file, line, rule, message }) => ({ file: file.split('\\').join('/'), line, rule, message }))
      .sort((a, b) => order(a.file, b.file) || a.line - b.line || order(a.rule, b.rule) || order(a.message, b.message));
    const result = { ran: true, files: r.linted, skipped, mcpRules: r.mcpRules, parseErrors: r.parseErrors, unparsed: r.unparsed, crashes: r.crashes, findings, ...(Object.keys(other).length && { otherFiles: other }), ...(submodules.length && { submodules }) };
    // For the text report and the SARIF file only: not enumerable, so --json keeps its shape.
    return Object.defineProperties(result, { folders: { value: folders }, suppressed: { value: r.suppressed }, list: { value: list }, rules: { value: r.rules } });
  } catch (e) {
    const why = e.stderr !== undefined || e.syscall ? `git could not list the files (is ${dir} a git repository?)` : e.message.split('\n')[0];
    return { ran: false, error: why };
  }
}

// Code files that git does not track yet and does not ignore. The scan leaves them out, so it must say so.
async function untrackedFiles(dir) {
  const { listFiles } = await import('./engine.mjs');
  return listFiles(dir, ['--others', '--exclude-standard']).files.length;
}

// Workspaces have their dependencies in other package.json files, so those still need a lockfile.
function noDependencies(dir) {
  try {
    if (['pnpm-workspace.yaml', 'bun.lock', 'bun.lockb', ...LOCKS].some((f) => existsSync(join(dir, f)))) return false;
    const pkg = parseJson(readFileSync(join(dir, 'package.json'), 'utf8'));
    return !pkg.workspaces && ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].every((f) => !Object.keys(pkg[f] ?? {}).length);
  } catch {
    return false;
  }
}

async function dependencies(dir, fixes, via) {
  if (noDependencies(dir)) return { ran: true, checked: 0, skipped: { workspace: 0, git: 0, file: 0, noVersion: 0 }, advisories: [] };
  try {
    const { packages, skipped } = readLockfiles(dir, undefined, via);
    const unread = [];
    const advisories = await lookupAdvisories(packages, undefined, { fixes, unread });
    const others = fixes && await cleanFixes(fixes, advisories);
    return { ran: true, checked: packages.length, skipped, advisories, ...(unread.length && { unread }), ...(others && { others }) };
  } catch (e) {
    return { ran: false, error: e.message };
  }
}

const advisoryCount = (n) => (n === 1 ? '1 advisory' : `${n} advisories`);

function report(c, d, fixes, via, none, { read, ignored, named }, untracked) {
  const out = [];
  if (!c.ran) out.push(`Code: the code check did not run: ${c.error}`);
  else {
    out.push(`Code: ${plural(c.findings.length, 'finding')} in ${plural(c.files, 'file')} (${skippedText(c.skipped, c.folders)})`);
    for (const note of heldBack(c.files, c.suppressed, c.otherFiles, c.submodules?.map(safe))) out.push(`  ${note}`);
    for (const f of c.findings) out.push(`  ${f.file}:${f.line} ${f.rule}  ${f.message}`);
    if (untracked) out.push(`  ${plural(untracked, 'new file')} ${untracked === 1 ? 'is' : 'are'} not in git yet and ${untracked === 1 ? 'was' : 'were'} not checked`);
    if (!c.mcpRules) out.push('  MCP rules skipped: no tracked file mentions MCP');
    if (c.parseErrors) out.push(`  ${plural(c.parseErrors, 'file')} could not be parsed and ${c.parseErrors === 1 ? 'was' : 'were'} not checked`);
    for (const x of c.unparsed.slice(0, 10)) out.push(`    ${x.file}:${x.line} ${x.error}`);
    if (c.parseErrors > 10) out.push(`    and ${c.parseErrors - 10} more`);
    for (const x of c.crashes) out.push(`  not checked, a rule crashed: ${x.file}: ${x.error}`);
  }
  out.push('');
  if (!d.ran) out.push(`Dependencies: the advisory check did not run: ${d.error}`);
  else if (none) out.push('Dependencies: package.json lists none, so there is nothing to check');
  else {
    const n = d.advisories.length;
    out.push(`Dependencies: ${advisoryCount(n)} in ${plural(d.checked, 'package version')}`);
    const unread = d.unread ?? [], isUnread = (a) => unread.some((u) => u.id === a.id && u.package === a.package && u.version === a.version);
    if (unread.length) out.push(`  the advisory check did not finish: details not read for ${advisoryCount(new Set(unread.map((u) => u.id)).size)} (${unread[0].error})`);
    // One line per package version. The list is worst first, so the first advisory of a group has its highest severity.
    const groups = new Map(); // Map.groupBy needs Node 21
    for (const a of d.advisories) {
      const name = `${a.package}@${a.version}`;
      groups.set(name, [...(groups.get(name) ?? []), a]);
    }
    for (const [name, all] of groups) {
      const [a] = all, fixable = all.filter((x) => x.fixed).length;
      const some = fixable < all.length ? ` (${fixable} of ${all.length}; ${all.some(isUnread) ? 'no fixed version or details not read' : 'no fixed version'} for the rest)` : '';
      const major = fixable && isMajor(a.version, fixes.get(name)) ? ' major' : '';
      const others = d.others.get(name);
      const but = others ? `, which has ${others} other ${others === 1 ? 'advisory' : 'advisories'}` : others === null ? ', not checked for other advisories' : '';
      const fix = fixable ? `fixed in ${fixes.get(name)}${major}${but}${some}` : all.some(isUnread) ? 'details not read' : 'no fixed version';
      const as = aliases(a, via);
      const [parent, ...more] = [...(via.get(name) ?? [])].sort(order);
      const relation = a.relation === 'transitive' && parent ? `via ${parent}${more.length ? ` +${more.length} more` : ''}` : a.relation;
      out.push(`  ${a.severity.padEnd(8)}  ${name}${as.length ? ` as ${as.join(', ')}` : ''}  ${all.length === 1 ? a.id : `${all.length} advisories`}  ${fix}  ${relation}${all.length === 1 ? `  ${a.summary}` : ''}`);
    }
    const rest = unread.filter((u) => !d.advisories.some((a) => a.id === u.id && a.package === u.package && a.version === u.version));
    for (const u of rest.slice(0, 10)) out.push(`  details not read  ${u.package}@${u.version}  ${u.id}`);
    if (rest.length > 10) out.push(`    and ${rest.length - 10} more`);
    if (groups.size < n) out.push('  To see each advisory, run the scan with --json.');
    const { workspace, git, file, noVersion } = d.skipped;
    const kinds = [workspace && plural(workspace, 'workspace link'), git && `${git} git`, file && `${file} file`, noVersion && `${noVersion} without a version`].filter(Boolean);
    if (kinds.length) out.push(`  skipped: ${kinds.join(', ')}`);
  }
  if (ignored.length) out.push(`  lockfile read: ${read.join(' and ')}${named ? ', which packageManager names' : ''}; not read: ${ignored.join(', ')}`);
  else if (read.length > 1) out.push(`  lockfiles read: ${read.join(', ')}`);
  else if (read[0] === 'npm-shrinkwrap.json') out.push('  lockfile read: npm-shrinkwrap.json');
  return out.map(safe).join('\n');
}

const folderWord = (dir, folder) => shellWord(relative(process.cwd(), join(dir, folder)) || '.');
const scanCommand = (dir, folder) => `ringosec scan ${folderWord(dir, folder)}`;
const newCommand = (dir, folder, base) => `ringosec new ${folderWord(dir, folder)} --base ${shellWord(base)}`;

/** The folders below dir whose lockfile the branch changes. */
function changedBelow(dir, base) {
  const changed = changedLockFolders(dir, base);
  return lockFolders(dir).filter((o) => changed.has(o.folder));
}

/** What is wrong with the folder someone named, or ''. */
function notFolder(dir, path) {
  const at = statSync(dir, { throwIfNoEntry: false });
  return at?.isDirectory() ? '' : at ? `${path} is not a folder` : `there is no folder ${path}`;
}
function needsFolder(dir, path) {
  const why = notFolder(dir, path);
  if (why) throw new Error(`${why}. To name a branch, use --base`);
}

/** For `new` in a folder with no lockfile: the same error, with the folder to run it on when there is one. */
function withFolder(e, dir, base) {
  if (!e.message.startsWith('no package-lock.json')) return e;
  try {
    const [first, ...more] = changedBelow(dir, base);
    if (first) return new Error(`${e.message}. This branch changes the lockfile in ${first.folder}${more.length ? ` and ${plural(more.length, 'more folder')}` : ''}. Run \`${newCommand(dir, first.folder, base)}\``);
    const root = rootAbove(dir);
    if (root) return new Error(`${e.message}. Run \`${newCommand(dir, root, base)}\`: the lockfile there covers this workspace`);
  } catch { /* no git here, or a base it does not know: the missing lockfile is still the first thing to say */ }
  return e;
}

function othersReport(others, dir) {
  if (!others.length) return '';
  const out = [`  ${others.length === 1 ? '1 other folder has its' : `${others.length} other folders have their`} own lockfile, which this scan did not check:`];
  for (const { folder, readable } of others.slice(0, 20)) out.push(`    ${folder}  ${readable ? `run \`${scanCommand(dir, folder)}\`` : 'this lockfile cannot be read'}`);
  if (others.length > 20) out.push(`    and ${others.length - 20} more; list them all with \`git ls-files | grep -E '/(package-lock\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|yarn\\.lock)$'\``);
  return `\n${out.map(safe).join('\n')}`;
}

// A folder name is untrusted text that the user may paste into a shell.
function shellWord(path) {
  let word = path.split(sep).join('/').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '');
  if (word.startsWith('-')) word = `./${word}`;
  return /^[\w./@-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

// Would `ringosec init --fix` write the weekly fix here? Its own answer, and no when a workflow already calls it.
function weeklyFixWorks(dir) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).replace(/\n$/, '');
    return !hasWeeklyFix(top) && init(dir, { fix: true, dry: true }).code === 0;
  } catch { return false; }
}

// For a folder whose weekly fix is set up but still a dry run: how to get the pull request.
function stillDryRun(dir) {
  try {
    const [top, prefix] = execFileSync('git', ['rev-parse', '--show-toplevel', '--show-prefix'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).split('\n');
    const step = leaveDryRun(top, prefix.replace(/\/$/, '') || '.');
    return step ? ` The weekly fix here is still a dry run; to have it open a pull request, ${safe(step)}.` : '';
  } catch { return ''; }
}

// The names package.json gives a package when they are not its own.
const aliases = (a, via) => [...(via.as?.get(`${a.package}@${a.version}`) ?? [])].filter((n) => n !== a.package).sort(order);
// Here only under other names: the weekly fix leaves those out.
const aliasOnly = (a, via) => {
  const names = via.get(`${a.package}@${a.version}`);
  return names?.size > 0 && aliases(a, via).length === names.size;
};

// What to upgrade, in words that fit the list above: only direct packages, only packages others brought in, or both.
function upgradeAdvice(advisories) {
  const fixable = advisories.filter((a) => a.fixed);
  if (!fixable.some((a) => a.relation === 'transitive')) return 'upgrade the packages above to their "fixed in" versions';
  if (fixable.every((a) => a.relation === 'transitive')) return 'upgrade the packages above named after "via", which may not be enough';
  return 'upgrade the packages above that are direct to their "fixed in" versions; for the others, upgrade the package named after "via", which may not be enough';
}

// One next step per result (flows.md B). Name only commands that exist in this build.
function nextStep(c, d, dir, others, ignored, untracked, via) {
  if (!c.ran) {
    if (c.error.startsWith('git could not list')) {
      const inGit = 'run `ringosec scan` on a folder inside a git repository (git must be installed)';
      return d.ran && d.advisories.some((a) => a.fixed) ? `${upgradeAdvice(d.advisories)}; to check the code too, ${inGit}.` : `${inGit}.`;
    }
    if (/^Cannot find (module|package)/.test(c.error)) return 'reinstall ringosec, then run `ringosec scan` again.';
    return 'check that the files in this folder can be read, then run `ringosec scan` again.';
  }
  if (!d.ran) {
    if (/OSV/.test(d.error)) return 'check that this machine can reach api.osv.dev, then run `ringosec scan` again.';
    if (/^pnpm-lock\.yaml lockfileVersion [0-8]\./.test(d.error)) return 'this lockfile is from an older pnpm. With pnpm 9 or later, `pnpm install --lockfile-only` writes a new one. That can also change versions, so review it, then run `ringosec scan` again.';
    if (/is not supported; only/.test(d.error) && !d.error.startsWith('lockfileVersion')) return 'this lockfile is not supported yet, so dependencies were not checked. The Code results above still apply.';
    if (d.error.startsWith('malformed yarn.lock')) return 'run `yarn install` next to package.json, then `ringosec scan` again.';
    if (d.error.startsWith('malformed pnpm-lock.yaml')) return 'run `pnpm install --lockfile-only` next to package.json, then `ringosec scan` again.';
    const root = d.error.startsWith('no package-lock.json') && rootAbove(dir);
    if (root) return `run \`${scanCommand(dir, root)}\`: the lockfile there covers this workspace.`;
    const [first, ...more] = d.error.startsWith('no package-lock.json') ? lockFolders(dir).filter((o) => o.readable) : [];
    if (first) {
      const others = more.length ? ` ${more.length === 1 ? '1 more folder has' : `${more.length} more folders have`} a lockfile.` : '';
      return `run \`${scanCommand(dir, first.folder)}\` to check the dependencies there.${others}`;
    }
    if (d.error.startsWith('no package-lock.json') && !existsSync(join(dir, 'package.json'))) return 'there is no package.json here, so only the code was checked. To check dependencies, run `ringosec scan` on the folder that has it.';
    return `${RELOCK}, then \`ringosec scan\` again.`;
  }
  if (c.crashes.length) return 'check the files listed as "not checked" by hand; the scan did not check them.';
  if (d.unread) return 'some advisory details could not be read, so this result is incomplete; run `ringosec scan` again.';
  const offerFix = weeklyFixWorks(dir);
  if (d.advisories.some((a) => a.fixed)) return `${upgradeAdvice(d.advisories)}${d.advisories.some((a) => a.fixed && a.relation === 'transitive') ? ';' : ','} then run \`ringosec scan\` again.` + (d.advisories.every((a) => !a.fixed || aliasOnly(a, via)) ? '' : offerFix ? ' `ringosec init --fix` sets up a weekly pull request for upgrades like these.' : stillDryRun(dir));
  if (c.findings.length) return 'fix the lines listed under Code, then run `ringosec scan` again. `ringosec init` scans every pull request.';
  if (d.advisories.length) return offerFix ? 'no fixed version is published yet; `ringosec init --fix` sets up a weekly check that tries one when it is.' : 'no fixed version is published yet.';
  if (untracked) return 'run `git add` on the new files, then `ringosec scan` again.';
  if (ignored.length) return `delete ${ignored.join(' and ')} if your project no longer uses it, then run \`ringosec scan\` again.`;
  const unread = others.find((o) => o.readable);
  if (unread) return `run \`${scanCommand(dir, unread.folder)}\` to check the dependencies there.`;
  if (c.suppressed) return 'check the lines your inline comments turned off by hand; the scan does not list them.';
  if (c.otherFiles) return `check the ${Object.keys(c.otherFiles).join(' and ')} files by hand; the scan does not read them.${c.files ? ' `ringosec init` scans your other code on every pull request.' : ''}`;
  if (c.submodules) return 'run `ringosec scan` in the repository of each submodule; this scan does not read them.';
  if (!c.files) return 'run `ringosec scan` on the folder that holds your source.';
  if (offerFix) return 'keep it that way: run `ringosec init --fix` to set up a weekly pull request for dependency upgrades.';
  return 'keep it that way: run `ringosec init` to scan the code on every pull request.';
}

function writeSarif(file, dir, c, d) {
  // GitHub closes every alert that an upload leaves out, so half a scan must not produce a file.
  if (!c.ran || !d.ran || d.unread || c.crashes.length) {
    console.error(`ringosec: ${safe(file)} was not written, because a check did not run or did not finish`);
    return false;
  }
  const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).replace(/\n$/, '');
  const findings = c.findings.map((f) => ({ ...f, file: toUri(prefix + f.file), message: plain(f.message) }));
  const sarif = toSarif(findings, c.rules, advisorySarif(d.advisories, dir, chooseLocks(dir).read, prefix));
  try {
    writeFileSync(file, sarif);
    return true;
  } catch (e) {
    console.error(`ringosec: ${safe(file)} was not written: ${safe(existsSync(dirname(file)) ? e.message : `there is no folder ${dirname(file)}`)}`);
    return false;
  }
}

function newReport(added) {
  const out = [];
  for (const [changed, what] of [[false, 'new package'], [true, 'changed version']]) {
    const list = added.filter((p) => p.changed === changed);
    if (list.length) out.push(plural(list.length, what));
    for (const p of list) {
      const age = p.at ? `from ${p.host ?? 'git'}  age not known`
        : p.ageError ? 'age not checked' : p.days === null ? 'age unknown (not on registry.npmjs.org)' : `published ${plural(p.days, 'day')} ago`;
      out.push(`  ${p.name}${p.version ? `@${p.version}` : ''}  ${p.direct ? 'direct' : 'transitive'}  ${age}`);
      const unread = new Set(p.unread?.map((u) => u.id));
      for (const a of p.advisories) out.push(`    ${a.severity}  ${a.id}  ${a.fixed ? `fixed in ${a.fixed}` : unread.has(a.id) ? 'details not read' : 'no fixed version'}  ${a.summary}`);
      for (const id of unread) if (!p.advisories.some((a) => a.id === id)) out.push(`    details not read  ${id}`);
    }
  }
  return out.map(safe).join('\n');
}

function hitReport({ hits, checked, lockfiles, unread, unreadable, shallow }, wanted) {
  const out = [], where = `${plural(checked, 'package version')} from ${plural(lockfiles, 'lockfile version')}`;
  if (hits.length) out.push(`${wanted ? 'Found' : 'Known malware'} in the git history of ${plural(new Set(hits.map((h) => h.path)).size, 'lockfile')}:`);
  else if (!wanted && (unread.length || unreadable.length || shallow)) out.push(`No malware found in ${where}, but the search is not complete`);
  else if (!wanted) out.push(`No known malware in ${where}`);
  for (const h of hits) {
    const ids = h.advisories.map((a) => `  ${a.id}`).join('');
    out.push('', `${h.package}@${h.version}${ids}`, `  ${h.path}`);
    out.push(`    came in   ${h.came.orBefore ? 'at or before ' : ''}${h.came.commit.slice(0, 10)}  ${h.came.day}${h.times > 1 ? `  (the first of ${h.times} times)` : ''}`);
    if (h.went) out.push(`    went out  ${h.went.commit.slice(0, 10)}  ${h.went.day}${h.times > 1 ? '  (the last time)' : ''}`);
    if (h.on.length) out.push(`    still there on ${h.on.slice(0, 5).join(', ')}${h.on.length > 5 ? ` and ${h.on.length - 5} more` : ''}`);
    else if (!h.went) out.push('    not there now; the commit that removed it could not be found');
  }
  const none = (wanted ?? []).filter((id) => !hits.some((h) => id === `${h.package}@${h.version}`));
  if (hits.length && none.length) out.push('');
  for (const id of none) out.push(`${id} was in none of ${where} that could be read`);
  return out.map(safe);
}

const NO_TRACE = 'An install that bypassed the lockfile leaves no trace here.';

/** Prints one repository's result, and returns its exit status. With `repo`, one of many: only what was found or not read, after its name. */
function showHits(r, wanted, repo) {
  const lines = (list) => list.map((l) => (repo && l ? `${repo}: ${l}` : l)).join('\n');
  if (repo ? r.hits.length : r.lockfiles) console.log(lines(hitReport(r, wanted && repo ? [] : wanted)));
  const errors = [];
  if (r.shallow) errors.push('Not complete: this is a shallow clone, so older commits are missing. Run `git fetch --unshallow`, then this command again');
  // One line per lockfile and reason: an old format can span hundreds of commits.
  const groups = new Map(); // Map.groupBy needs Node 21
  for (const u of r.unreadable) groups.set(`${u.path}\0${u.error}`, [...(groups.get(`${u.path}\0${u.error}`) ?? []), u]);
  for (const list of groups.values()) errors.push(safe(`Not read: ${plural(list.length, 'version')} of ${list[0].path}, first in ${list[0].commit.slice(0, 10)} (${list[0].day}): ${list[0].error}`));
  if (r.unread.length) errors.push(safe(`Details not read for ${advisoryCount(new Set(r.unread.map((u) => u.id)).size)}: ${r.unread[0].error}`));
  if (errors.length) console.error(lines(errors));
  return errors.length ? 2 : r.hits.length ? 1 : 0;
}

async function orgHits(org, wanted) {
  const done = [];
  const forks = await wereWeHitOrg(org, wanted, {
    progress: (name, n, of) => console.error(safe(`[${n}/${of}] ${name}`)),
    each: ({ name, result, error }) => {
      if (error !== undefined) console.error(safe(`Not searched: ${name}: ${error}`));
      done.push({ name, hits: result?.hits.map((h) => `${h.package}@${h.version}`) ?? [], error, none: !result?.lockfiles, status: error !== undefined ? 2 : result ? showHits(result, wanted, name) : 0 });
    },
  });
  const searched = done.filter((d) => d.error === undefined), none = searched.filter((d) => d.none).length;
  if (done.some((d) => d.hits.length)) console.log('');
  for (const id of wanted ?? ['Known malware']) {
    const hit = done.filter((d) => (wanted ? d.hits.includes(id) : d.hits.length));
    console.log(safe(hit.length ? `${id} was in ${plural(hit.length, 'repo')}: ${hit.map((d) => d.name).join(', ')}` : `${id} was in no lockfile that could be read`));
  }
  console.log(`Searched ${searched.length} of ${plural(done.length, 'repo')} of ${org}${none ? `, ${none} without a lockfile` : ''}${forks ? `, ${plural(forks, 'fork')} skipped` : ''}. A repo that your gh login cannot see is not in this list.\n${NO_TRACE}`);
  return done.some((d) => d.status === 2) ? 2 : done.some((d) => d.status === 1) ? 1 : 0;
}

async function main() {
  const lenient = typed(), [word] = lenient.positionals;
  if (word !== undefined && !COMMANDS.includes(word) && !lenient.values.help && !lenient.values.version) {
    console.error(`ringosec: unknown command "${safe(word)}": the commands are scan, new, done, were-we-hit and init${word === 'fix' ? '. For the weekly fix run `ringosec init --fix`' : ''}\nringosec --help shows them all`);
    process.exitCode = 2;
    return;
  }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: OPTIONS });
  if (values.help) return console.log(USAGE);
  if (values.version) return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  const [command, path = '.', ...rest] = positionals;
  if (command === 'new' && !rest.length) {
    if (values.base === '' || values.json || values.sarif !== undefined || values.fix) throw wrong('expected: new [path] [--base <ref>]');
    needsFolder(resolve(path), path);
    const usual = values.base === undefined ? originBranch(resolve(path)) : undefined;
    // Without a repository or a commit, naming a branch cannot help: say that first.
    if (values.base === undefined && !usual) needsCommit(resolve(path));
    // Never a guess: a branch compared with itself would say that nothing is new.
    if (values.base === undefined && !usual) throw new Error('git does not know the default branch of origin here. Name the branch to compare with, for example `--base origin/main`');
    // The full name, because a local branch can be called origin/main too.
    const base = values.base ?? `refs/remotes/origin/${usual}`;
    const note = {};
    const added = await newPackages(resolve(path), base, undefined, note).catch((e) => { throw withFolder(e, resolve(path), base); });
    if (added.length) console.log(newReport(added));
    if (usual) console.error(safe(`Compared with origin/${usual}`));
    if (note.movedFrom !== undefined) console.error(safe(`This branch moved the lockfile here from ${note.movedFrom === '.' ? 'the top folder' : note.movedFrom}: compared with the one there`));
    if (note.lastGood) console.error(safe(`The lockfile at "${base}" is not valid JSON: compared with the one at ${note.lastGood}, the last that can be read`));
    const [other, ...more] = changedBelow(resolve(path), base);
    if (other) console.error(safe(`Not checked: this branch also changes the lockfile in ${other.folder}${more.length ? ` and ${plural(more.length, 'more folder')}` : ''}. Run \`${newCommand(resolve(path), other.folder, base)}\``));
    if (note.unread.length) console.error(`Not checked: ${note.unread.join(' and ')} changed on this branch, and it cannot be read`);
    const noAge = added.filter((p) => p.ageError);
    if (noAge.length) console.error(safe(`Age not checked for ${plural(noAge.length, 'package')}: the npm registry did not answer (${noAge[0].ageError})${/^status /.test(noAge[0].ageError) ? '' : proxyHint()}`));
    const unread = added.flatMap((p) => p.unread ?? []);
    if (unread.length) console.error(safe(`Details not read for ${advisoryCount(new Set(unread.map((u) => u.id)).size)}: ${unread[0].error}`));
    process.exitCode = noAge.length || unread.length || note.unread.length ? 2 : added.some((p) => p.advisories.length) ? 1 : 0;
    return;
  }
  if (command === 'done' && !rest.length) {
    if (values.base === '' || values.test === '' || values.sarif !== undefined || values.fix || values.org !== undefined || values.package) throw wrong('expected: done [path] [--base <ref>] [--test <command>] [--json]');
    const dir = resolve(path);
    needsFolder(dir, path);
    const usual = values.base === undefined ? originBranch(dir) : undefined;
    if (values.base === undefined && !usual) needsCommit(dir);
    if (values.base === undefined && !usual) throw new Error('git does not know the default branch of origin here. Name the branch to compare with, for example `--base origin/main`');
    const base = values.base ?? `refs/remotes/origin/${usual}`;
    const r = await done(dir, base, { code, dependencies, test: values.test }).catch((e) => { throw withFolder(e, dir, base); });
    process.exitCode = { done: 0, 'not done': 1, 'needs a person': 3 }[r.verdict] ?? 2;
    if (values.json) return console.log(JSON.stringify(r, null, 2));
    const where = (f) => (f.file ? `${f.file}:${f.line} ${f.rule}` : `${f.package}@${f.version} ${f.id}${f.folder === '.' ? '' : ` in ${f.folder}`}`);
    console.log(safe(`${r.verdict[0].toUpperCase()}${r.verdict.slice(1)}: ${r.why}`));
    for (const f of r.gone) console.log(safe(`  gone: ${where(f)}`));
    for (const f of r.added) console.log(safe(`  new: ${where(f)}`));
    for (const line of r.output ?? []) console.log(`  | ${safe(line)}`);
    if (r.next) console.log(safe(`Next: ${r.next}`));
    return;
  }
  if (command === 'were-we-hit' && !rest.length) {
    const wanted = values.package && [...new Set(values.package)];
    if (wanted && !wanted.every((p) => PACKAGE.test(p))) throw wrong('--package takes one exact version, such as lodash@4.17.20; repeat --package for more');
    if (values.base || values.json || values.sarif !== undefined || values.fix || (values.org !== undefined && positionals.length > 1)) throw wrong('expected: were-we-hit [path | --org <name>] [--package <name@version>]...');
    if (values.org !== undefined) { process.exitCode = await orgHits(values.org, wanted); return; }
    const r = await wereWeHit(resolve(path), wanted);
    process.exitCode = showHits(r, wanted);
    if (r.lockfiles) console.log(`\n${NO_TRACE} Branches not fetched to this machine were not searched; \`git fetch --all\` gets them.`);
    else {
      console.error('Nothing searched: there is no package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml or yarn.lock in the history of the branches on this machine');
      process.exitCode = 2;
    }
    return;
  }
  if (values.org !== undefined) throw wrong('--org goes with were-we-hit: ringosec were-we-hit --org <name>');
  if (values.package !== undefined) throw wrong('--package goes with were-we-hit: ringosec were-we-hit --package <name@version>');
  if (values.test !== undefined) throw wrong('--test goes with done: ringosec done [path] [--test <command>]');
  if (command === undefined) throw wrong('no command: the commands are scan, new, done, were-we-hit and init');
  if (rest.length) throw wrong(`${command} takes one path`);
  if (values.base) throw wrong('--base goes with new: ringosec new [path] [--base <ref>]');
  if (command === 'init' && values.sarif !== undefined) throw wrong('--sarif goes with scan: ringosec scan --sarif <file>');
  const dir = resolve(path);
  const why = notFolder(dir, path);
  // With --json the answer stays JSON, with the reason in it.
  if (why && !values.json) {
    console.error(`ringosec: ${safe(why)}`);
    process.exitCode = 2;
    return;
  }
  if (command === 'init') {
    const { out, code: status } = init(dir, { fix: values.fix });
    process.exitCode = status;
    // A diff shows the repo's own file: no control characters.
    return console.log(out.split('\n').map(safe).join('\n'));
  }
  if (values.fix) throw wrong('--fix goes with init: ringosec init --fix');
  const fixes = new Map(), via = new Map();
  const [c, d] = [await code(dir), await dependencies(dir, values.json ? undefined : fixes, via)]; // --json does not print these
  const written = values.sarif === undefined || writeSarif(values.sarif, dir, c, d);
  const incomplete = !written || !c.ran || !d.ran || Boolean(d.unread) || c.crashes.length > 0;
  const found = (c.findings?.length ?? 0) + (d.advisories?.length ?? 0);
  process.exitCode = incomplete ? 2 : found ? 1 : 0;
  if (values.json) console.log(JSON.stringify({ schemaVersion: 1, code: c, dependencies: d }, null, 2));
  else {
    const others = c.ran && d.ran ? lockFolders(dir) : [];
    const untracked = c.ran ? await untrackedFiles(dir) : 0;
    const locks = chooseLocks(dir), { ignored } = locks;
    const limits = [ignored.length && `${ignored.join(' and ')} ${ignored.length === 1 ? 'was' : 'were'} not checked`, c.parseErrors && 'unparsed files were not checked', untracked && 'new files that are not in git yet were not checked', others.length && `${plural(others.length, 'other folder')} ${others.length === 1 ? 'was' : 'were'} not checked`].filter(Boolean);
    const clean = process.exitCode === 0 && c.files && !c.suppressed && !c.otherFiles && !c.submodules ? `\n\n${ignored.length || untracked ? '' : 'clean: '}no code findings and no known advisories${limits.length ? ` (${limits.join('; ')})` : ''}` : '';
    console.log(`${report(c, d, fixes, via, noDependencies(dir), locks, untracked)}${othersReport(others, dir)}${clean}\n\nNext: ${safe(nextStep(c, d, dir, others, ignored, untracked, via))}`);
  }
}

main().catch((e) => {
  console.error(`ringosec: ${safe(e.message)}${e.usage || e.code?.startsWith?.('ERR_PARSE_ARGS') ? `\n\n${usageOf(typed().positionals[0])}` : ''}`);
  process.exitCode = 2;
});
