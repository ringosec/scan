// ringosec/scan: lint the checked-out repo, report findings as annotations and SARIF.
// The scan makes no network request. Code never leaves the runner.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { LOCKS } from './advisories.mjs';
import { listFiles, scan } from './engine.mjs';
import { runFix } from './fix/action.mjs';
import { rootAbove, weeklyFixReads } from './fix/plan.mjs';
import { cell } from './fix/body.mjs';
import { plain, toSarif, toUri } from './sarif.mjs';
import { lockFolders, shell } from './init.mjs';
import { dependencyNote, folderNote, hasWeeklyFix, heldBack, scanSummary, skippedText, uncheckedNote } from './summary.mjs';

// The weekly fix workflow's two modes. Without RINGOSEC_MODE this is the scan.
if (process.env.RINGOSEC_MODE) {
  await runFix();
  await new Promise((done) => process.stdout.write('', done));
  process.exit();
}

// The files a pull request changes, or the reason git cannot tell. GitHub's merge commit has the base as its first parent;
// any other checked out commit would hide changed files, so only that one counts.
function changedFiles(dir) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 });
  if (git('rev-parse', 'HEAD').trim() !== process.env.GITHUB_SHA) return { why: 'the workflow checked out another commit than the pull request\'s merge' };
  try { git('rev-parse', '--verify', '-q', 'HEAD^1^{commit}'); }
  catch { return { why: 'actions/checkout needs `fetch-depth: 2`' }; }
  return { changed: new Set(git('diff', '--name-only', '--no-renames', '--relative', '--diff-filter=d', '-z', 'HEAD^1', '--', '.').split('\0')) };
}

const input = (name, dflt) => process.env[`INPUT_${name.toUpperCase()}`]?.trim() || dflt;
const root = process.env.GITHUB_WORKSPACE || process.cwd();
const dir = resolve(root, input('path', '.'));
const failOn = input('fail-on', 'none');
if (!['none', 'finding'].includes(failOn)) throw new Error(`fail-on must be none or finding, got ${failOn}`);

// Lockfiles `ringosec scan` cannot read: their dependencies are not checked either.
const UNREAD = ['bun.lock', 'bun.lockb'];
// Workflow-command escaping, per GitHub's runner (toCommandValue / toCommandProperties).
const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

const outside = relative(root, dir).split(sep)[0] === '..';
if (outside || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
  const path = input('path', '.');
  console.log(`::error title=ringosec::path: ${esc(outside ? `${path} is outside the checkout` : `there is no folder ${path}`)}`);
  process.exit(1);
}

let inCheckout;
try {
  inCheckout = listFiles(dir);
} catch (e) {
  // Only git's "no repository here or above". Any other git failure keeps its own message.
  if (!/not a git repository \(or any/.test(e.stderr)) throw e;
  console.log('::error title=ringosec::nothing is checked out here. Add this step before ringosec/scan: - uses: actions/checkout@v5');
  process.exit(1);
}
const { files, skipped, folders, other, submodules } = inCheckout;
const { changed, why } = input('changed-only', 'false') === 'true' && process.env.GITHUB_EVENT_NAME === 'pull_request' ? changedFiles(dir) : {};
if (why) console.log(`ringosec: changed-only: all files were scanned, ${why}`);
const r = await scan(dir, changed ? files.filter((f) => changed.has(f)) : files);
const findings = r.findings
  .map((f) => ({ ...f, file: relative(root, join(dir, f.file)).split('\\').join('/') }))
  .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));

const sarifPath = join(root, 'ringosec.sarif');
writeFileSync(sarifPath, toSarif(findings.map((f) => ({ ...f, file: toUri(f.file), message: plain(f.message) })), r.rules));
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sarif=${sarifPath}\nfindings=${findings.length}\n`);
// Folder and submodule names come from the scanned repo: no control characters in the log, a code span in the summary.
const safe = (f) => f.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
const named = folders.map(safe);
// The dependency note, once for the log and once for the summary.
let note = '', summaryNote = '';
const inLog = (c) => `\`${c}\``, inSummary = (c) => cell(c, 200);
const folderArgument = (path) => shell(safe(path.startsWith('-') ? `./${path}` : path));
const noteFor = (locked) => {
  const path = relative(root, locked).split('\\').join('/');
  if (path.split('/')[0] === '..') return; // above the checkout
  const offer = weeklyFixReads(locked, path || '.') && !hasWeeklyFix(root);
  [note, summaryNote] = [inLog, inSummary].map((code) => dependencyNote(offer, path && folderArgument(path), code));
};
if (LOCKS.some((f) => existsSync(join(dir, f)))) {
  noteFor(dir);
} else {
  const unread = UNREAD.filter((f) => existsSync(join(dir, f)));
  const locked = lockFolders(dir, [...LOCKS, ...UNREAD]);
  if (unread.length || locked.length) {
    const offer = !hasWeeklyFix(root);
    const under = locked.map((o) => ({ ...o, path: relative(root, join(dir, o.folder)).split('\\').join('/') }));
    const parts = {
      unread,
      folders: under.map((o) => ({ folder: safe(o.path), readable: o.readable })),
      fixes: under.filter((o) => offer && o.readable && weeklyFixReads(dir, o.path))
        .map((o) => `ringosec init --fix ${folderArgument(o.path)}`),
    };
    note = folderNote(parts, (f) => f, inLog);
    summaryNote = folderNote(parts, (f) => cell(f), inSummary);
  } else {
    const up = rootAbove(dir); // a workspace folder: its lockfile is above it
    if (up) noteFor(resolve(dir, up));
  }
}
const held = heldBack(changed ? 1 : r.linted, r.suppressed, other, submodules.map(safe));
// An unparsed or crashed file's path, from the repo root like a finding's.
const fromRoot = (file) => relative(root, join(dir, file)).split('\\').join('/');
const unchecked = [
  uncheckedNote(r.unparsed.map((x) => `${fromRoot(x.file)}:${x.line}`), 'could not be parsed'),
  uncheckedNote(r.crashes.map((x) => fromRoot(x.file)), 'crashed a rule'),
].filter(Boolean);
if (process.env.GITHUB_STEP_SUMMARY && (findings.length || note || skipped || held.length || unchecked.length)) {
  const notes = [...unchecked, ...(skipped ? [skippedText(skipped, folders.map((f) => cell(f)))] : []), ...heldBack(changed ? 1 : r.linted, r.suppressed, other, submodules.map((f) => cell(safe(f))))];
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, scanSummary(findings, summaryNote, notes));
}

// What was not checked comes first: GitHub shows only the first 10 warnings of a step.
if (r.parseErrors) console.log(`::warning title=ringosec::${r.parseErrors} file(s) could not be parsed and were not checked`);
if (r.crashes.length) console.log(`::warning title=ringosec::${r.crashes.length} file(s) crashed a rule and were not checked`);
if (skipped) console.log(`ringosec: ${skippedText(skipped, named)}`);
for (const note of held) console.log(`::warning title=ringosec::${esc(note)}`);
for (const x of r.unparsed.slice(0, 10)) console.log(`::warning file=${escProp(fromRoot(x.file))},line=${x.line},title=ringosec::not checked, could not be parsed: ${esc(x.error)}`);
if (r.parseErrors > 10) console.log(`ringosec: and ${r.parseErrors - 10} more that could not be parsed`);
for (const f of findings) console.log(`::warning file=${escProp(f.file)},line=${f.line},title=${escProp(f.rule)}::${esc(f.message)}`);
if (!r.mcpRules) console.log('MCP rules skipped: no tracked file mentions MCP');
console.log(`ringosec: ${findings.length} finding(s) in ${r.linted} file(s)${changed ? ' this pull request changes' : ''}, ${r.ms} ms`);
if (note) console.log(note);
if (failOn === 'finding' && findings.length) process.exit(1);
