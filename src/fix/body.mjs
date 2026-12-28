// The weekly fix PR's title and body. Pure: no network, no files, no clock.
// Every string from advisories, packages, evidence and logs is hostile: it only appears inside a code
// span or a fence, where GitHub and GitLab make no links, mentions, issue references or HTML.
import { compare, line, NO_VERDICT, severityRank } from './select.mjs';

const LIMIT = 60_000; // characters
// The same text in every PR: a link with the repo or test output in it would leak them.
const TELL_US = 'Wrong or stuck? [Tell us](https://ringosec.com/feedback). The link carries nothing about this repo.';
const TRY_MAJOR = 'To try a major upgrade in a pull request of its own, see [Major upgrades](https://github.com/ringosec/scan/blob/main/docs/weekly-fix.md#major-upgrades).';
const VERDICTS = ['reachable', 'unsure'];
export const NAME = /^(@[A-Za-z0-9~-][\w.~-]*\/)?[A-Za-z0-9~-][\w.~-]*$/;
export const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// For plain text and the lines of try.sh, where no code span protects a name: other characters become `?`.
export const plainNames = (names) => names.map((name) => name.replace(/[^\w@/.~-]/g, '?').slice(0, 100)).join(', ');
// What to do about patch-package patches made for another version, or '' without one.
export const patchNote = (names) => (names.length
  ? `patches/ holds a patch for ${plainNames(names)}, made for another version. Delete it if the new version has the fix, or make it again with: npx patch-package ${plainNames(names).replaceAll(',', '')}` : '');
const MAJOR_NOTE = '**This is a major upgrade (or a 0.x minor one): it may break code that your tests do not cover. Read the package\'s changelog before you merge.**\n\n';
const REASONS = {
  'no-fix': 'no fixed version is published.',
  major: 'a major version (or 0.x minor) change.',
  weekly: 'the weekly pull request handles it.',
  closed: 'an earlier pull request with this upgrade was closed without merging.',
  failed: 'its tests failed on an earlier run, and neither the package nor the code has changed since. To try it again, start the workflow by hand.',
  'other-major': 'another major version of this package is also installed, and this pull request targets that one.',
  'other-major-out': 'another major version of this package was tried instead, and it is not in this pull request.',
  cap: 'over the limit of packages for one pull request.',
  'malware-no-fix': 'a malware advisory, and no fixed version is published.',
  'malware-major': 'a malware advisory, fixed only in a major version (or 0.x minor) change.',
};

// No terminal colours, control, bidi or invisible characters, and no text that could open a comment.
export const clean = (value) => String(value ?? '')
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
  .replaceAll('<!--', '<!\u200b--');
const cut = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
const ticks = (text) => Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));

function code(value, max = 200) {
  const text = cut(clean(value).trim(), max) || '(none)';
  const mark = '`'.repeat(ticks(text) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${mark}${pad}${text}${pad}${mark}`;
}

function fence(text, info = '') {
  const mark = '`'.repeat(Math.max(3, ticks(text) + 1));
  return `${mark}${info}\n${text}\n${mark}`;
}

// The last 20 lines of what a command printed, in a fence, or '' if it printed nothing. try.sh uses it too.
export function lastLines(log) {
  const lines = String(log ?? '').split(/\r\n|\r|\n/);
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  return lines.length ? fence(lines.slice(-20).map((l) => cut(clean(l), 400)).join('\n')) : '';
}

// A pipe ends a table cell even inside a code span, and a backslash before it confuses the escape.
export const cell = (value, max = 100) => code(String(value).replaceAll('|', '¦'), max);

const some = (list, max, format, join) => [
  ...list.slice(0, max).map((item) => format(item)),
  ...(list.length > max ? [`+${list.length - max} more`] : []),
].join(join);

const verdictOf = (v) => (VERDICTS.includes(v) ? v : 'unsure');
const unjudged = (v) => v.verdict === NO_VERDICT.verdict && v.why === NO_VERDICT.why;
const severityOf = (v) => (/^[A-Z]+$/.test(v) ? v : code(v, 30));
const advisoryLink = (id) => (/^[A-Za-z0-9-]{1,80}$/.test(id) ? `[${id}](https://osv.dev/vulnerability/${id})` : code(id, 80));

// `file:line`, linked to the base commit when the repo, sha, path and line are all well formed.
function place({ file, line }, { repo, baseSha, projectUrl }) {
  if (!file) return null;
  const at = Number.isInteger(line) && line > 0 ? line : null;
  const label = code(at ? `${file}:${at}` : file);
  const parts = String(file).split('/');
  if (!at || !(projectUrl || /^[\w.-]+\/[\w.-]+$/.test(repo)) || !/^[0-9a-f]{7,64}$/.test(baseSha) || parts.includes('..') || file.length > 300) return label;
  const path = parts.map((p) => encodeURIComponent(p.toWellFormed()).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
  const blob = projectUrl ? `${projectUrl}/-/blob` : `https://github.com/${repo}/blob`;
  return `[${label}](${blob}/${baseSha}/${path}#L${at})`;
}

// Two installed versions share advisories: link each one once.
const links = (advisories) => some([...new Set(advisories.map((a) => a.id))], 3, advisoryLink, ' ');

function advisoryLine(a, p, run) {
  const own = verdictOf(a.verdict) !== verdictOf(p.verdict) || a.why !== p.why;
  const elsewhere = a.file && (a.file !== p.advisories[0].file || a.line !== p.advisories[0].line);
  return `- ${advisoryLink(a.id)}, ${severityOf(a.severity)}, ${code(a.version, 60)} fixed in ${code(a.fixed, 60)}: ${code(a.summary)}`
    + (own ? ` ${verdictOf(a.verdict) === 'unsure' ? 'Unsure' : 'Reachable'}: ${code(a.why, 200)}` : '')
    + (elsewhere ? ` At ${place(a, run)}.` : '');
}

const openLine = (open, max) => `Still open after this upgrade: ${some(open, max, (a) => `${advisoryLink(a.id)}, ${severityOf(a.severity)}, `
  + (Number.isInteger(a.tooNew) ? `fixed in ${code(a.fixed, 60)}, which was published less than ${a.tooNew} days ago`
    : a.ownAdvisory ? `fixed in ${code(a.fixed, 60)}, which has the advisory ${advisoryLink(a.ownAdvisory)}`
    : a.fixed ? `fixed only in ${code(a.fixed, 60)}` : 'no fixed version is published'), '; ')}`;

function evidence(p, run, max, plain) {
  const first = p.advisories[0];
  const at = place(first, run);
  const sure = verdictOf(p.verdict) === 'reachable';
  const symbols = [first.evidence?.symbols ?? []].flat();
  const chain = [first.evidence?.chain ?? []].flat();
  const names = symbols.length ? `${some(symbols, 5, (s) => code(s, 60), ', ')} of ` : '';
  return [
    `### ${code(p.name, 100)}${plain ? '' : `: ${sure ? (at ? 'your code calls it' : 'reachable') : 'unsure'}`}`,
    at && (sure ? `${at} references ${names}${code(p.name, 100)}.` : `See ${at}.`),
    !plain && `Why: ${p.why ? code(p.why, 300) : 'no reason was given.'}`,
    chain.length > 1 && `Chain: ${code(chain.slice(0, 10).join(' > '), 300)}`,
    !sure && !plain && 'We have not shown whether your code reaches this.',
    p.needsNode && `Newer Node: ${code(p.name, 100)} ${code(p.now ?? p.to, 60)} needs Node ${code(p.needsNode, 60)}, and your package.json states ${code(p.statesNode, 60)}.`,
    p.peerRange !== undefined && `peerDependencies keeps ${code(p.peerRange, 100)}: ${p.peerDev ? 'the new version is only for your own development' : 'where no other section lists this package, only the lockfile changes'}. `
      + 'People who install your package can still install an affected version.',
    p.along?.length && `Upgraded along with it, because their peer ranges only allow matching versions: ${some(p.along, 10, (a) => `${code(a.name, 100)} ${code(a.from, 60)} → ${code(a.to, 60)}`, ', ')}`,
    p.remaining?.length && `Older copies still installed after this upgrade: ${some(p.remaining, 5, (v) => code(v, 120), ', ')}`,
    ...p.advisories.slice(0, max).map((a) => advisoryLine(a, p, run)),
    p.advisories.length > max && `- and ${p.advisories.length - max} more advisories`,
    // A blank line, so that it is not read as part of the last list item. Named in full unless the body is too long.
    p.open?.length && `\n${openLine(p.open, max * 40)}`,
  ].filter(Boolean).join('\n');
}

// The packages that were not in the lockfile before, so that a long lockfile change is explained.
function newPackages({ added = [], removed = 0 }, it, max) {
  if (!added.length) return null;
  const count = (n) => `${n} ${n === 1 ? 'package' : 'packages'}`;
  const shown = added.slice(0, max).map((p) => some(p.versions, 3, (v) => code(`${p.name}@${v}`, 120), ', '));
  return `## Packages this ${it} adds\n${count(added.length).replace(' ', ' new ')}: ${shown.join(', ')}${added.length > max ? ` and ${added.length - max} more` : ''}.`
    + (removed ? ` ${count(removed)} ${removed === 1 ? 'is' : 'are'} no longer installed.` : '');
}

// npm 12 does not run an install script that package.json does not approve, and says so only in the install log.
function notApproved(unapproved = []) {
  // A name like `--all` would be an option of the command.
  const found = unapproved.filter((p) => NAME.test(p.name) && !p.name.startsWith('-')).slice(0, 20);
  if (!found.length) return null;
  const list = found.flatMap((p) => p.versions.map((v) => code(`${p.name}@${v}`, 300)));
  const one = list.length === 1;
  return `npm 12 skips the install script${one ? '' : 's'} of ${list.join(', ')}, because \`allowScripts\` in your package.json approves only ${one ? 'another version' : 'other versions'}. `
    + `If you trust ${one ? 'it' : 'them'}, run ${code(`npm approve-scripts ${found.map((p) => p.name).join(' ')}`, 5000)} on this branch after \`npm ci\`, and commit package.json.`;
}

// A left-out package that the upgrades fixed on the way.
function fixedToo(p) {
  const list = (versions) => some(versions, 5, (v) => code(v, 60), ', ');
  // The copy on the line of an old one took its place, else a newer one. An older major would read as a downgrade.
  const sameLine = p.now.filter((v) => p.from.some((old) => line(old) === line(v)));
  const took = sameLine.length ? sameLine : p.now.filter((v) => p.from.some((old) => compare(v, old) > 0));
  const now = took.length ? `→ ${list(took)}`
    : p.now.length ? `is no longer installed, only ${list(p.now)}` : '→ no longer installed';
  return `- ${code(p.name, 100)} ${some(p.from, 3, (v) => code(v, 60), ', ')} ${now}: ${links([...p.advisories, ...(p.open ?? [])])}`;
}

// All of a left-out package's advisories stay open, also the ones that no upgrade fixes.
const worstOf = (items) => items.flatMap((p) => [p.severity, ...(p.open ?? []).map((a) => a.severity)]).filter(Boolean)
  .sort((a, b) => severityRank(a) - severityRank(b))[0];

// The most serious first, since a long list is cut. Then what was tried and failed, then by name.
const mostSerious = (items) => {
  const key = (p) => `${severityRank(worstOf([p]))}${Object.hasOwn(REASONS, p.reason) ? 1 : 0}${JSON.stringify([p.name, p.from, p.to ?? p.target, p.reason])}`;
  return items.map((p) => [key(p), p]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, p]) => p);
};

// An item that is not upgraded. Ones dropped while resolving have no `from` or advisories.
function skipped(p, { projectUrl, major }, plain, inPr) {
  let reason = Object.hasOwn(REASONS, p.reason) ? REASONS[p.reason] : code(p.reason, 600);
  if (p.reason === 'closed' && Number.isInteger(p.heldBy?.number)) {
    // Not "reopen it": GitHub refuses that once the branch holds a newer PR's commit.
    const pr = `${projectUrl ? '!' : '#'}${p.heldBy.number}`;
    reason = `${reason.slice(0, -1)}: ${pr}. To get it again, edit the description of ${pr} and delete ${code(p.heldBy.pair, 200)} from its last line.`;
  }
  if (['major', 'malware-major'].includes(p.reason) && p.advisories?.some((a) => !a.fixed)) reason += ' Some of these advisories have no fixed version yet.';
  // Without a pull request nothing can be merged first.
  if (p.reason === 'cap' && Number.isInteger(p.cap)) {
    reason = `${major ? 'one major upgrade per' : `over the limit of ${p.cap} packages for one`} pull request${inPr ? '; a later run takes it after this one is merged' : ''}.`;
  }
  const from = p.from?.length ? ` ${some(p.from, 3, (v) => code(v, 60), ', ')}` : '';
  const to = p.to ?? p.target;
  const worst = worstOf([p]);
  const unsure = p.verdict === 'unsure' && !(plain && unjudged(p)) ? ` Unsure: ${code(p.why, 200)}` : '';
  const found = p.advisories?.length ? ` ${links([...p.advisories, ...(p.open ?? [])])}` : '';
  const moved = !p.now ? '' : p.now.length
    ? ` The upgrades above also changed it: now installed ${some(p.now, 5, (v) => code(v, 60), ', ')}.` : ' The upgrades above also removed it.';
  return `- ${p.reason?.startsWith('malware-') ? '**Warning:** ' : ''}${code(p.name, 100)}${from}${to ? ` → ${code(to, 60)}` : ''}${worst ? `, ${severityOf(worst)}` : ''}: `
    + `${projectUrl ? reason.replaceAll('pull request', 'merge request') : reason}${found}${unsure}${moved}`;
}

// One shell word, safe to paste.
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;

// The command as it ran. try.sh gives all lines after `npm ci` to one bash, which stops at the first that fails.
function asRun(command) {
  const text = String(command).split('\n').map(clean).join('\n').trimEnd();
  if (!text.includes('\n')) return text;
  const [, install = '', lines] = /^(npm ci && )?([\s\S]*)$/.exec(text);
  return `${install}bash -eo pipefail -c ${quoted(lines)}`;
}

// The tests get one second run when they fail. A fixed word says which run needed it; anything else says nothing.
const AGAIN = new Map([
  ['base', 'On the base commit'],
  ['upgrades', 'With these upgrades'],
  ['both', 'On the base commit and with these upgrades'],
]);

// "Loaded" is all we know: not that the fixed code ran.
function loadedLine(touched = {}, upgrades) {
  const names = (answer) => upgrades.map((u) => u.name).filter((name) => (touched[name] ?? 'unknown') === answer);
  const list = (all) => some(all, 10, (name) => code(name), ', ');
  const [ran, idle, unknown] = ['ran', 'not seen', 'unknown'].map(names);
  if (!ran.length && !idle.length) return '';
  if (ran.length === upgrades.length) return 'Your tests loaded every upgraded package.';
  return [
    ran.length && `Your tests loaded ${list(ran)}.`,
    idle.length && `${ran.length ? 'They' : 'Your tests'} did not load ${list(idle)}, so they say little about ${idle.length === 1 ? 'it' : 'them'}.`,
    unknown.length && `Not known for ${list(unknown)}.`,
  ].filter(Boolean).join(' ');
}

function testRun({ command = 'npm ci && npm test', node, baseSha, baseExit, exit, runUrl, flaky, touched, lintOnly, snapshots, log, projectUrl }, upgrades) {
  const loaded = loadedLine(touched, upgrades);
  const status = (n) => (Number.isInteger(n) ? `exit ${n}` : 'exit not recorded');
  const ours = projectUrl ? String(runUrl).startsWith(`${projectUrl}/-/`) && /^[\w./:-]+$/.test(runUrl)
    : /^https:\/\/github\.com\/[\w./-]+$/.test(runUrl);
  const url = ours ? ` [Job log](${runUrl})` : '';
  const shown = asRun(command);
  const ran = shown.includes('\n') ? `${fence(shown, 'sh')}\nRan` : code(shown);
  return [
    '## Test run',
    `${ran}${node ? ` on Node ${code(node, 30)}` : ''}. Base${baseSha ? ` ${code(baseSha, 64)}` : ''}: ${status(baseExit)}. With these upgrades: ${status(exit)}.${AGAIN.has(flaky) ? ` ${AGAIN.get(flaky)}, the tests failed once and passed when run again.` : ''}${url}`,
    ...(lintOnly ? ['The test script only runs a linter or a type check. It only proves that this command still passes, not that the project works.'] : []),
    ...(snapshots ? ['The test script rewrites its snapshots, so a changed snapshot does not fail.'] : []),
    ...(loaded ? [loaded] : []),
    lastLines(log) || 'No test output was captured.',
    `This ran in your runner, next to the new packages' code. ${projectUrl ? 'Your own CI is a second check:' : 'If your CI runs on pull requests, it is a second check:'}`,
    projectUrl ? "see this merge request's pipelines." : 'click **Approve workflows to run**.',
  ].join('\n');
}

// A path as one shell word, safe to paste.
function shellWord(path) {
  const name = clean(path).replace(/^-/, './-');
  return /^[\w./-]+$/.test(name) ? name : quoted(name);
}

function check(upgrades, run, max) {
  const { command = 'npm ci && npm test', baseSha, branch = 'ringosec/fix', folder, files = [] } = run;
  const linked = upgrades.some((u) => u.advisories.slice(0, max).some((a) => place(a, run)?.startsWith('[')));
  const shown = asRun(command);
  // Seen from `folder`, where the commands run. One package.json keeps the short line everyone knows.
  const changed = files.map((f) => (folder && f.startsWith(`${folder}/`) ? f.slice(folder.length + 1) : f));
  const usual = ['package.json', 'package-lock.json'];
  const paths = changed.every((f) => usual.includes(f)) ? usual : changed.map(shellWord);
  const diff = /^[0-9a-f]{7,64}$/.test(baseSha) && `git diff ${baseSha} -- ${paths.join(' ')}`;
  const commands = [
    `git fetch origin ${branch} && git checkout FETCH_HEAD`,
    folder && `cd ${shellWord(folder)}`,
    // Joined, so that a failed line is still the result at the end.
    ...(diff && shown.includes('\n') ? [`${shown} && ${diff}`] : [shown, diff]),
  ].filter(Boolean).join('\n');
  return `## Check it yourself\n${fence(commands, 'sh')}\nOpen each ${linked ? 'file:line link above; open each ' : ''}advisory link for the fixed version.`;
}

// 0 advisories leaves out the details of each package. `rows` is how many upgrades the table shows.
function render({ upgrades, listed, warnings, added, removed, unapproved }, run, advisories, others, rows = upgrades.length) {
  // No upgrade has a verdict: show how serious each one is, and say the rest once.
  const plain = upgrades.every((p) => unjudged(p) && p.advisories.every(unjudged));
  const it = run.projectUrl ? 'merge request' : 'PR';
  const table = upgrades.length && [
    '## Upgrades',
    `| Package | From → to | ${plain ? 'Severity' : 'Verdict'} | Advisory |`,
    '|---|---|---|---|',
    ...upgrades.slice(0, rows).map((p) => `| ${cell(p.name)} | ${some(p.from, 3, cell, ', ')} → ${cell(p.now ?? p.to)} | ${plain ? severityOf(p.severity) : verdictOf(p.verdict)} | ${links(p.advisories)} |`),
    ...(plain ? [
      '',
      'Every upgrade is unsure: Ringo does not check yet whether your code reaches an advisory.',
      `If you close this ${it} without merging it, the same versions are not offered again.`,
    ] : []),
    ...(rows < upgrades.length ? ['', `- and ${upgrades.length - rows} more upgrades`] : []),
    ...(advisories ? [] : ['', `The details of each package are left out, because this ${it} has too many upgrades to show them.`]),
  ].join('\n');
  const also = listed.filter((p) => p.fixed);
  const alsoFixed = also.length && [
    '## Also fixed by these upgrades',
    ...also.slice(0, others).map(fixedToo),
    ...(also.length > others ? [`- and ${also.length - others} more packages`] : []),
  ].join('\n');
  const rest = [...mostSerious(warnings), ...mostSerious(listed.filter((p) => !p.fixed))];
  // The malware comes first. Without the details there is room for all of it, within reason.
  const shown = advisories ? others : Math.max(others, Math.min(warnings.length, 50));
  const hidden = worstOf(rest.slice(shown));
  const notHere = rest.length && [
    `## Not in this ${it}`,
    ...rest.slice(0, shown).map((p) => skipped(p, run, plain, upgrades.length > 0)),
    ...(rest.length > shown ? [`- and ${rest.length - shown} more packages${hidden ? `, the most serious ${severityOf(hidden)}` : ''}`] : []),
  ].join('\n');
  // Only in a weekly PR on GitHub: GitLab has no major upgrades, and the major PR is one.
  const canTryMajor = upgrades.length && !run.projectUrl && !run.major && listed.some((p) => p.reason === 'major' && p.direct);
  // select.mjs reads the marker back from closed PRs, so it keeps the planned versions and stays last.
  const marker = upgrades.filter((p) => NAME.test(p.name) && VERSION.test(p.to)).map((p) => `${p.name}@${p.to}`);
  // What npm really installed, as planned=installed, for scripts/monthly-report.mjs.
  const installed = upgrades.filter((p) => NAME.test(p.name) && VERSION.test(p.to) && VERSION.test(p.now ?? '')).map((p) => `${p.name}@${p.to}=${p.now}`);
  return `${[
    table,
    ...(advisories ? upgrades.map((p) => evidence(p, run, advisories, plain)) : []),
    alsoFixed,
    newPackages({ added, removed }, it, Math.min(20, others)),
    notApproved(unapproved),
    testRun(run, upgrades),
    check(upgrades, run, advisories),
    notHere,
    canTryMajor && TRY_MAJOR,
    TELL_US,
    installed.length && `<!-- ringosec-installed ${installed.join(' ')} -->`,
    marker.length && `<!-- ringosec ${marker.join(' ')} -->`,
  ].filter(Boolean).join('\n\n')}\n`;
}

/**
 * @param {{upgrades: object[], listed: object[], warnings: object[], devOnly?: boolean, added?: object[], removed?: number, unapproved?: object[]}} selection as returned by selectionFor()
 * @param {object} [run] the test run; every field is optional
 * @param {string} [run.command] default "npm ci && npm test"
 * @param {string} [run.node] exact Node version
 * @param {string} [run.repo] "owner/name"
 * @param {string} [run.projectUrl] a GitLab project's URL (CI_PROJECT_URL): links go there instead of GitHub
 * @param {string} [run.baseSha]
 * @param {number} [run.baseExit] exit code on the base commit
 * @param {number} [run.exit] exit code with these upgrades
 * @param {string} [run.runUrl] https://github.com/… job log
 * @param {string} [run.branch] the PR's branch, default "ringosec/fix"
 * @param {string} [run.folder] the project's folder in the repo, default the root
 * @param {string[]} [run.files] every file the PR changes, from the repo's root
 * @param {string} [run.flaky] the run that failed once and then passed: "base", "upgrades" or "both"
 * @param {Record<string, string>} [run.touched] per package: "ran", "not seen" or "unknown", from touchedFrom()
 * @param {boolean} [run.lintOnly] `npm test` only runs linters or type checks
 * @param {boolean} [run.snapshots] `npm test` rewrites its snapshots
 * @param {string} [run.log] test output of the upgraded run; the last 20 lines are shown
 * @param {boolean} [run.major] the PR holds one major upgrade
 * @returns {{title: string, body: string}}
 */
export function prBody(selection, run = {}) {
  const n = selection.upgrades.length;
  let body;
  const fits = (...size) => {
    body = (run.major ? MAJOR_NOTE : '') + render(selection, run, ...size);
    return body.length <= LIMIT;
  };
  // Show less until it fits: fewer advisories per package first, then fewer listed packages, then no details
  // of each package, then fewer rows. The marker always names every package.
  if (![[10, 30], [5, 20], [2, 10], [1, 5]].some((size) => fits(...size))) {
    for (let rows = n; !fits(0, 5, rows) && rows > 0;) rows = Math.floor(rows * 0.9);
  }
  // `chore` for development tools only: semantic-release publishes a version for every `fix`.
  return { title: `${selection.devOnly ? 'chore(deps-dev)' : 'fix(deps)'}: upgrade ${n} ${n === 1 ? 'package' : 'packages'} with known advisories${run.major ? ' to a new major version' : ''}`, body };
}

// What is not upgraded, escaped as in a PR body: its "Not in this PR" section, renamed, as no PR may come.
export const notes = (listed, warnings) => (listed.length || warnings.length
  ? `\n${prBody({ upgrades: [], listed, warnings }).body.replace(/^[\s\S]*?## Not in this PR\n/, '## Not tested this week\n')}`
  : '');

// Malware that gets no PR, one sentence for each kind. Holds package text: escape or clean it before printing.
export function malwareLines(warnings) {
  return [
    [warnings.filter((p) => !p.to), 'and has no fixed version', 'Remove it'],
    [warnings.filter((p) => p.to), 'and only a major version (or 0.x minor) change fixes it', 'Upgrade it by hand or remove it'],
  ].flatMap(([malware, why, action]) => {
    const found = malware.flatMap((p) => p.from.map((v) => `${p.name}@${v}${p.to ? ` (fixed in ${p.to})` : ''}`));
    if (!found.length) return [];
    const more = found.length > 10 ? ` and ${found.length - 10} more` : '';
    return [`Known malware is installed ${why}: ${found.slice(0, 10).join(', ')}${more}. `
      + `${action}, then change every password, token and key that the computers it was installed on could read.`];
  });
}
