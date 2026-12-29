// `ringosec init [--fix]`: write the workflow that runs the scan, or the weekly fix. GitLab, Bitbucket, Azure and Jenkins get the scan. No commit, no push, no overwrite (a job for another folder is added at the end), no network.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, sep } from 'node:path';
import { LOCKS, parseJson, readLockfile, readLockfiles, RELOCK, workspaceFiles } from './advisories.mjs';
import { lockDir } from './fix/plan.mjs';
import { readProject } from './fix/resolve.mjs';
import { CHANGED, lintOnly, onlyMarked, provesNothing, rewritesSnapshots, testScript, usable } from './fix/test-script.mjs';
import { notCheckedOut } from './checkout.mjs';

// Third parties and our Action are pinned by full commit SHA. Bump by hand, with the version comment.
// RINGO is the commit the v1 tag points at.
const RINGO = '5b40b5de7db7d4a64437c12a99470bd6e461a5fa';
// Said without looking: init cannot see the setting. Every owner a workflow of ours uses must be in the list.
const allow = (list) => `If your organization limits which actions may run, an organization owner has to allow these first
(organization Settings > Actions > General > Policies):
  ${list}`;

const SCAN = {
  file: '.github/workflows/ringosec.yml',
  text: `# Written by \`ringosec init\`. Scans the JS and TS code on each pull request (not the lockfile).
# Findings show on the run and, where code scanning is on, in the Security tab.
# The job does not fail on findings. Set fail-on to finding when you want it to.
name: ringosec
on:
  pull_request:
  merge_group: # so that a merge queue does not wait for this check
  push:
    branches: [main, master]
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }} # a scan of a push finishes: it updates the Security tab
permissions:
  contents: read
jobs:
  scan:
    if: github.event_name != 'merge_group' # scanned on the pull request; a skipped job counts as passed
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      actions: read # the upload step needs it on private repositories
      contents: read
      security-events: write # to upload findings to the Security tab
    steps:
      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          persist-credentials: false
      - uses: ringosec/scan@${RINGO}
        id: scan
        with:
          fail-on: none
      - uses: github/codeql-action/upload-sarif@536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7
        # No code scanning, or a pull request from a fork: the upload fails, the job must not.
        continue-on-error: true
        # Upload also when fail-on: finding fails the scan step.
        if: \${{ !cancelled() && steps.scan.outputs.sarif }}
        with:
          sarif_file: \${{ steps.scan.outputs.sarif }}
`,
  next: `Nothing was committed. Commit the file and push it; the next pull request gets a scan.\n\n${allow('ringosec/*, actions/*, github/*')}`,
};

const FIX = {
  file: '.github/workflows/ringosec-fix.yml',
  text: `# Written by \`ringosec init --fix\`. Every Monday: upgrade dependencies that have advisories, run your
# tests, and open one pull request if they pass. With dry-run: true it opens nothing and prints the
# pull request in the run's log. Package names and versions go to api.osv.dev and the npm registry.
# Tests need a secret or a database? Add \`test-command:\` under \`with:\` with a command that passes without.
name: ringosec fix
on:
  schedule: [{ cron: '17 6 * * 1' }]
  workflow_dispatch:
permissions: {}
jobs:
  fix:
    permissions:
      contents: write # only the job that opens the pull request writes, and it runs none of your code
      pull-requests: write
      actions: read # finds what failed last week, so it is not tried again
    uses: ringosec/scan/.github/workflows/fix.yml@${RINGO}
    with:
      dry-run: true
`,
  next: `Nothing was committed.

Change one setting: repository Settings > Actions > General > turn on
"Allow GitHub Actions to create and approve pull requests". An organization can lock it; then an
organization owner has to turn it on.

${allow('ringosec/*, actions/*')}

Then commit the file to your default branch, start the workflow by hand (Actions > ringosec fix >
Run workflow) and read the pull request it would open. Change dry-run to false to have it opened.

In a public repository, GitHub turns off scheduled workflows after 60 days without repository
activity. Turn it on again in the Actions tab (ringosec fix > Enable workflow):
https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows`,
};

// Other CI tools run the CLI. CLI is a commit on main whose scan reads pnpm and Yarn lockfiles too. Bump by hand.
const CLI = 'bd01f682c1a7b5d43382ce79035b40479d02bfc4';
// npm 12 refuses git installs unless told otherwise; `root` instead of `all` fails on npm 11.
const PACKAGE = `"github:ringosec/scan#${CLI}"`;
// A failed npm install exits 1, the same as findings, so the install and the scan are told apart.
const RUN = `npm install -g --allow-git=all ${PACKAGE} && { ringosec scan || [ $? -eq 1 ]; }`;
const ABOUT = `Written by \`ringosec init\`. Scans the JS and TS code, and checks the packages in the lockfile for advisories.
# Package names and versions go to api.osv.dev; your source code does not leave the job.`;
const SHOWN = 'Findings do not fail the job; a check that could not run does.';
const NEXT = 'Nothing was committed. Commit the file and push it; the next run scans your code.';

// `at` finds the CI from the origin's host, `add` is what to paste into a file that is already there.
const GITLAB_JOB = `ringosec:
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  script:
    - npm install -g --allow-git=all ${PACKAGE} || exit 2
    - ringosec scan
  allow_failure:
    exit_codes: 1 # findings show as a warning; a check that could not run fails the job
`;
const BITBUCKET_STEP = `- step:
    name: ringosec
    image: node:24
    script:
      - ${RUN}
`;
const AZURE_STEPS = `- task: UseNode@1
  inputs:
    version: 24.x
- script: ${RUN}
  displayName: ringosec
`;
const JENKINS_STAGE = `stage('ringosec') {
  steps {
    script {
      def code = sh(returnStatus: true, script: 'd=$(mktemp -d) && npm install -g --allow-git=all --prefix "$d" --cache "$d/npm" ${PACKAGE} || exit 2; "$d/bin/ringosec" scan')
      if (code == 1) unstable('ringosec: findings, see the log')
      if (code > 1) error('ringosec: a check did not run or did not finish')
    }
  }
}
`;
const indent = (text, by) => text.replace(/^(?=.)/gm, ' '.repeat(by));
const OTHER = [
  {
    file: '.gitlab-ci.yml',
    at: /(^|[@/.])gitlab\./,
    text: `# ${ABOUT}\n# ${SHOWN}\n${GITLAB_JOB}`,
    add: GITLAB_JOB,
    where: 'Add this job to it. If the file lists `stages:` without `test`, give the job a `stage:` from your list',
  },
  {
    file: 'bitbucket-pipelines.yml',
    at: /(^|[@/.])bitbucket\.org[:/]/,
    text: `# ${ABOUT}\n# ${SHOWN}\npipelines:\n  pull-requests:\n    '**':\n${indent(BITBUCKET_STEP, 6)}`,
    add: BITBUCKET_STEP,
    where: "Add this step under `pull-requests:`, `'**':`",
  },
  {
    file: 'azure-pipelines.yml',
    at: /(^|[@/.])(dev\.azure\.com|visualstudio\.com)[:/]/,
    text: `# ${ABOUT}\n# ${SHOWN}\ntrigger: [main, master]\npool:\n  vmImage: ubuntu-latest\nsteps:\n${AZURE_STEPS}`,
    add: AZURE_STEPS,
    where: 'Add these steps to it',
    next: `${NEXT}\n\nIn Azure DevOps, create a pipeline from the file (Pipelines > New pipeline). To scan pull requests in\nAzure Repos, add that pipeline as a build validation policy on your main branch.`,
  },
];

const RECIPE = `No CI file was written: this repository's origin is not one \`ringosec init\` knows. Run this in your CI, with
Node 20.19 or later and git:

  ${RUN}

${SHOWN}`;

const has = (root, f) => existsSync(join(root, f));

/** Tracked folders below dir with a lockfile, and whether we can read it. */
export function lockFolders(dir, names = LOCKS) {
  const listed = execFileSync('git', ['ls-files', '-z', '--', ...names.map((f) => `*/${f}`)], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
  const folders = new Set(listed.split('\0').filter(Boolean).map((f) => dirname(f)).filter((f) => !f.split('/').includes('node_modules')));
  return [...folders].sort().map((folder) => {
    try {
      readLockfiles(join(dir, folder));
      return { folder, readable: true };
    } catch {
      return { folder, readable: false };
    }
  });
}

/** The folders the job has to name: none when the lockfile is at the top. `stop` says why no job can pass. */
function jobFolders(root) {
  const stop = (why) => ({ stop: `${why}\nNo file was written.` });
  const top = LOCKS.some((f) => has(root, f));
  const all = top ? [] : lockFolders(root);
  const folders = all.filter((o) => o.readable).map((o) => o.folder);
  if (!folders.length) {
    try {
      readLockfiles(root);
    } catch (e) {
      return stop(`The scan would fail in your CI: ${e.message}${all.length ? `\nLockfiles that cannot be read: ${all.map((o) => JSON.stringify(o.folder)).join(', ')}` : ''}`);
    }
  }
  for (const folder of folders) {
    const why = refused(folder) ?? (/[$\p{Cf}]/u.test(folder) ? 'it has a $ or an invisible character' : undefined);
    if (why) return stop(`The job cannot name the folder ${JSON.stringify(folder)}: ${why}.`);
  }
  const unread = all.filter((o) => !o.readable).map((o) => JSON.stringify(o.folder));
  const note = folders.length ? `The job scans only the folders with a lockfile: ${folders.join(', ')}.\n${unread.length ? `Left out, their lockfile cannot be read: ${unread.join(', ')}.\n` : ''}\n` : '';
  return { folders, note };
}

/** `text` with one scan per folder. Every folder runs, and the worst exit code is the job's. */
function scanEach(text, folders) {
  if (!folders.length) return text;
  const names = folders.map((f) => shell(f.startsWith('-') ? `./${f}` : f)).join(' ');
  const each = (scan) => `code=0; for f in ${names}; do ${scan} "$f" || { s=$?; [ $s -le $code ] || code=$s; }; done`;
  const run = `npm install -g --allow-git=all ${PACKAGE} && { ${each('ringosec scan')}; [ $code -le 1 ]; }`;
  const yaml = (line) => `'${line.replaceAll("'", "''")}'`;
  const groovy = (line) => line.replace(/[\\']/g, '\\$&');
  return text
    .replaceAll(`- ${RUN}`, () => `- ${yaml(run)}`)
    .replaceAll(`- script: ${RUN}`, () => `- script: ${yaml(run)}`)
    .replaceAll(RUN, () => run)
    .replaceAll('- ringosec scan\n', () => `- ${yaml(`${each('ringosec scan')}; exit $code`)}\n`)
    .replaceAll(`"$d/bin/ringosec" scan'`, () => `${groovy(`${each('"$d/bin/ringosec" scan')}; exit $code`)}'`);
}

// The CI file for the host, or what to paste when the repository already has one.
function otherCi(root, remote) {
  const found = OTHER.find((c) => has(root, c.file));
  const theirs = found ? readFileSync(join(root, found.file), 'utf8') : '';
  if (theirs.includes('github:ringosec/scan')) {
    const refused = theirs.includes('--allow-git=all') ? '' : `\nnpm 12 refuses its install line. Put --allow-git=all after "npm install -g" in ${found.file}.`;
    return { out: `${found.file} already runs ringosec. Nothing was changed.${refused}`, code: 0 };
  }
  const { folders, note: scanned, stop } = jobFolders(root);
  if (stop) return { out: stop, code: 2 };
  if (!found && has(root, 'Jenkinsfile')) return { out: `Add this stage to your Jenkinsfile. The agent needs Node 20.19 or later and git:\n\n${scanEach(JENKINS_STAGE, folders)}\n${scanned}Findings mark the build unstable; a check that could not run fails it. No file was written.`, code: 0 };
  const ci = found ?? OTHER.find((c) => c.at.test(remote));
  if (!ci) return { out: `${scanEach(RECIPE, folders)}${scanned && `\n\n${scanned.trim()}`}`, code: 0 };
  const path = join(root, ci.file);
  // Only the Azure file names a branch: GitLab has a variable for it, Bitbucket runs on pull requests.
  const file = scanEach(ci.text, folders);
  const { text, note } = file.includes('[main, master]') ? onBranch(file, defaultBranch(root), true) : { text: file, note: '' };
  try {
    writeFileSync(path, text, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return { out: `${ci.file} already exists, so nothing was written. ${ci.where}:\n\n${scanEach(ci.add, folders)}\n${scanned}${SHOWN}`, code: 0 };
  }
  return { out: `Wrote ${ci.file}:\n\n${text}\n${scanned}${note}${ci.next ?? NEXT}`, code: 0 };
}

const NO_TEST = 'This repository has no test script, so no pull request can be opened yet. Set test-command under `with:` in the file.';

const MEMBERS_TEST = 'The package.json at the top has no test script, but its workspaces do, so no pull request can be opened yet. Set test-command under `with:` in the file.';

const PASSES = 'The test script always passes, also when a test fails, so no pull request can be opened yet. Set test-command under `with:` in the file.';

const HIDDEN = 'The test script can pass when a test fails: a pipe or `;` after the tests hides their result. No pull request can be opened yet. Set test-command under `with:` in the file.';

const WATCH = 'The test script runs in watch mode, so it never ends and no pull request can be opened yet. Set test-command under `with:` in the file to one that ends.';

const CHANGES = 'The test script tests changed files only, so it can pass without running any test, and no pull request can be opened yet. Set test-command under `with:` in the file to one that runs them all.';

// `ng test` with a Karma builder watches by default, also with CI set and no terminal; the unit-test builder does not. Measured
// with Angular 19, 20 and 21. The runner has no display, so the browser has to be headless too. In doubt: false.
const NG_TEST = /^\s*(?:npx\s+)?ng\s+test(?:\s+(?!--(?:no-)?watch|-c(?=[\s=]|$)|--configuration)[^\s"'`$\\&|;<>()#]+)*\s*$/;
const KARMA = ['@angular-devkit/build-angular:karma', '@angular/build:karma'];
function karmaWatches(root, script) {
  if (!NG_TEST.test(script)) return false;
  try {
    const { projects } = JSON.parse(readFileSync(join(root, 'angular.json'), 'utf8'));
    const targets = Object.values(projects).map((p) => (p.architect ?? p.targets)?.test).filter(Boolean);
    return targets.length > 0 && targets.every((t) => KARMA.includes(t.builder) && !JSON.stringify(t).includes('"watch":')
      && (!t.options?.karmaConfig || !/singleRun(?!['"]?\s*:\s*false)/.test(readFileSync(join(root, t.options.karmaConfig), 'utf8'))));
  } catch { return false; }
}

// Only the fixed names from testScript are ever printed: package.json is untrusted text.
// atTop: root is the top of the repository, where its workflows run.
function noTest(root, atTop = false) {
  let scripts, found;
  try {
    scripts = parseJson(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
    found = testScript(scripts);
  } catch {
    return `${NO_TEST}\n\n`;
  }
  if (!found.why) return karmaWatches(root, scripts.test) ? `${WATCH} For example:\n\n  test-command: npx ng test --watch=false --browsers=ChromeHeadless\n\n` : '';
  const why = { watch: WATCH, changed: CHANGES, passes: PASSES, hidden: HIDDEN, none: NO_TEST }[found.why];
  const other = found.other;
  const ci = atTop && !usable(scripts?.['test:unit']) && !usable(scripts?.['test:ci']) && ciTest(root);
  if (ci) return `${why} For example:\n\n  test-command: ${ci}\n\n`;
  if (!other && atTop && workspacesTest(root)) return `${why === NO_TEST ? MEMBERS_TEST : why} For example:\n\n  test-command: npm test --workspaces --if-present\n\n`;
  if (!other) return `${why}\n\n`;
  return `${why} For example:

  test-command: npm run ${other}

${other.startsWith('test:') ? '' : 'It only proves that this command still passes, not that the project works.\n\n'}`;
}

// A one-line `run:` value without its quotes. Escapes are not read.
const unquoted = (value) => value.match(/^'([^']*)'\s*(?:#.*)?$/)?.[1] ?? value.match(/^"([^"\\]*)"\s*(?:#.*)?$/)?.[1] ?? value;

// The jobs of a workflow in the plain layout: block style, `run:` on one line or in a `|` or `>` block. Anything
// else is not read. No YAML parser: what cannot be told from the lines says nothing.
// A job that runs in another folder tests something else, so it is left out.
// GitHub's own Windows and macOS runners. Any other label can be Linux.
const SYSTEM = /^runs-on:\s*(['"]?)(?:windows|macos)-(?:latest|\d+)[\w-]*\1\s*(?:#.*)?$/;
function plainJobs(text) {
  const jobs = [];
  let topEnv = false;
  let inJobs = false, jobAt, job, keyAt, key, itemAt, step, blockAt;
  // A folded block is one command. With an empty line or one further in it is several: not read.
  const endBlock = () => {
    const { read, folded, lines } = blockAt;
    blockAt = undefined;
    if (!read) return;
    while (lines.length && !lines.at(-1).trim()) lines.pop();
    if (!folded) step.run.push(...lines);
    else if (new Set(lines.map((l) => l.search(/\S/))).size === 1) step.run.push(lines.map((l) => l.trim()).join(' '));
  };
  for (const line of text.split(/\r?\n/)) {
    const at = line.search(/\S/);
    if (blockAt !== undefined) {
      if (at < 0 || at > blockAt.column) { if (blockAt.read) blockAt.lines.push(line); continue; }
      endBlock();
    }
    if (at < 0 || line[at] === '#') continue;
    if (line.includes('working-directory')) {
      if (!inJobs || !job || at <= jobAt) return [];
      job.elsewhere = true;
    }
    if (at === 0 && /^env:/.test(line)) topEnv = true;
    if (at === 0) { inJobs = /^jobs:\s*(#.*)?$/.test(line); job = jobAt = undefined; continue; }
    if (!inJobs) continue;
    jobAt ??= at;
    if (at <= jobAt) { jobs.push((job = { steps: [] })); keyAt = key = undefined; continue; }
    if (!job) continue;
    keyAt ??= at;
    if (at === keyAt && line[at] !== '-') {
      key = line.slice(at).match(/^([\w-]+):/)?.[1];
      itemAt = undefined;
      if (key === 'services') job.services = true;
      if (key === 'env') job.env = true;
      if (key === 'runs-on') job.system = SYSTEM.test(line.slice(at));
      if (key === 'container') job.container = !line.includes('${{');
    }
    const [, lead, name, value] = line.match(/^(\s*(?:-\s+)?)([\w-]+):\s*(.*)$/) ?? [];
    if (key === 'steps' && line[at] === '-') {
      itemAt ??= at;
      if (at === itemAt) job.steps.push((step = { run: [] }));
    }
    const block = /^[|>][+-]?\d*\s*(#.*)?$/.test(value ?? '');
    const inStep = key === 'steps' && itemAt !== undefined && lead?.length === itemAt + 2;
    const run = inStep && name === 'run';
    if (inStep && name === 'env') step.env = true;
    if (inStep && name === 'uses') step.uses = value;
    if (key === 'steps' && step && name === 'node-version' && lead.length > itemAt + 2) step.node = value;
    if (block) blockAt = { column: lead.length, read: run, folded: value[0] === '>', lines: [] };
    else if (run) step.run.push(unquoted(value));
  }
  if (blockAt) endBlock();
  // An alias can bring one job's folder into another.
  if (jobs.some((j) => j.elsewhere) && /(?::|-)\s+\*[\w-]+\s*(#.*)?$/m.test(text)) return [];
  return jobs.filter((j) => !j.elsewhere).map((j) => (topEnv ? { ...j, env: true } : j));
}

// Only these exact commands count, so nothing from the workflow is ever printed.
const TESTS = /^(npm (run )?test|npm t|(pnpm|yarn)( run)? test)( |$)/;
const RUNNERS = /^npx (?:vitest run|jest(?!.* --(?:clearCache|listTests|showConfig|init|version|help)))(?: |$)/;
const NAMED_TESTS = /^(?:npm run|(?:pnpm|yarn)(?: run)?) (test[:-][\w:-]+)(?: |$)/;
const SCRIPTS = /^(?:npm run|(?:pnpm|yarn)(?: run)?) (build|codegen|generate)$/;
const PLAYWRIGHT = /^npx playwright install(?: --with-deps| chromium| firefox| webkit| chrome| msedge)*$/;

// The same two rules as try/try.sh.
const RUNS_PLAYWRIGHT = /(?<![\w./-])playwright\s+test(?![\w:-])/;
const GETS_BROWSERS = /(?<![\w./-])playwright\s+install(?![\w-])/;

// NAME=value words before a command. A value that runs a command is not read.
const VARIABLES = /^(?:[A-Za-z_]\w*=(?:"[^"`(]*"|'[^']*'|[^\s"'`()]*)\s+)+/;

// Flags that change what npm prints, not what it runs. Every other flag stays, so the command is not known.
const HARMLESS = /^(?:-s|--silent|-q|--quiet|--if-present)$/;
/** The command in its usual spelling. What follows ` -- ` goes to the script and stays. */
function usual(command) {
  const words = command.replace(/^xvfb-run -a\s+/, '').split(/\s+/);
  if (!/^(?:npm|pnpm|yarn)$/.test(words[0])) return words.join(' ');
  const end = words.includes('--') ? words.indexOf('--') : words.length;
  return words.filter((w, i) => i >= end || !HARMLESS.test(w)).join(' ').replace(/^npm run-script /, 'npm run ');
}

const PUPPETEER = /^npx puppeteer browsers install(?: (?:chrome|chrome-headless-shell|firefox))?$/;
/** The same step in our own words, or undefined for one we do not know. */
function preparation(command) {
  const script = command.match(SCRIPTS)?.[1];
  if (script) return `npm run ${script}`;
  if (command === 'npx prisma generate') return 'npx prisma generate';
  if (PUPPETEER.test(command)) return command;
  if (PLAYWRIGHT.test(command)) return `npx playwright install${command.includes(' --with-deps') ? ' --with-deps' : ''}`;
}

// Steps before the tests that the weekly job lacks and that hold names of the repo's own: said, never printed.
// The options of `docker run` end at the image: a -d after it belongs to the program inside.
const FLAG = '--(?:rm|init|interactive|tty|privileged|read-only|publish-all|no-healthcheck|oom-kill-disable|quiet)|-[itPq]+';
const WORD = `(?:"[^"]*"|'[^']*'|[^\\s"'])+`;
const DETACHED = new RegExp(`^(?:sudo )?docker (?:container )?run(?: (?:(?:${FLAG})(?= )|(?!(?:${FLAG}) )-[\\w-]+(?:=${WORD}| (?!-)${WORD})))*? (?:--detach|-[itPq]*d[itPq]*p?)(?= |$)`);
// Actions that start a database, each looked up in its own repository.
const DATABASE = /^['"]?(?:supercharge\/(?:mongodb|redis)-github-action|harmon758\/postgresql-action|ankane\/setup-(?:postgres|mysql|mariadb|mongodb|elasticsearch)|ikalnytskyi\/action-setup-postgres|shogo82148\/actions-setup-(?:mysql|redis)|mirromutth\/mysql-action|getong\/(?:mariadb|redis)-action|elastic\/elastic-github-actions\/elasticsearch)@/i;
const COPIES_ENV = /^cp(?: -[nfv]+)* (?:\.\/)?((?!-)[\w.-]+) (?:\.\/)?\.env$/;
// Actions that install a program ubuntu-latest does not have (its software list, 27 Dec 2026), and a script that starts with it.
const TOOL = /^['"]?(?:oven-sh\/setup-(bun)|denoland\/setup-(deno)|(pnpm)\/action-setup)@/i;
const STARTS = { bun: /^bunx?(?: |$)/, deno: /^deno(?: |$)/, pnpm: /^pn(?:pm|px)(?: |$)/ };
const TOOL_TESTS = /^(?:bun(?: run)?|deno(?: task)?) test(?: |$)/; // CI may run the tests with the tool itself
const SETUP = {
  container: DETACHED,
  apt: /^(sudo )?apt(-get)?( -\S+)* install( |$)/,
  compose: /^(sudo )?docker[ -]compose( .*)? up( |$)/,
  legacy: /^npm (ci|i|install)( .*)? --legacy-peer-deps( |$)/,
  force: /^npm (ci|i|install)( (?!-- )\S+)* (--force|-f)( |$)/,
  // A package other than npm itself: a pinned npm is no tool the tests call.
  global: /^(?:sudo )?npm (?=(?:[^;|&]* )?(?:-g|--global)(?: |$))(?:(?:-g|--global) )?(?:i|install|add) (?:[^;|&]* )?['"]?(?!npm(?![\w.-])|\S*:\/\/)[\w@]/,
  identity: /^git config (?:set )?(?:--replace-all )?--global (?:--replace-all )?user\.(?:name|email) \S/,
  // Only a newer pip is no package the tests call.
  python: /^(?:sudo )?(?:pip3?|python3? -m pip) install (?!(?:-\S+ )*pip(?:[=<>~!]\S*)?(?: -\S+)*$)\S/,
  server: /^(?:nohup )?(?:(?:npm|pnpm|yarn) (?:start|run (?!build|test|lint|codegen|generate)[\w:.-]+)|node (?!-)[\w./-]+)(?:\s[^;|]*)?&$/,
  waits: /^(?:[^;|]*& *)?(?:(?:npx|pnpx|yarn|pnpm exec|pnpm dlx)(?: -y| --yes)? )?wait-on /,
};
// Test scripts that start and stop their own server: start-server-and-test, with its two other names.
const OWN_SERVER = /(?<![\w./-])(?:start-server-and-test|server-test|start-test)(?![\w-])/;

// One plain version. A matrix, an expression, lts/*, node and latest say nothing.
const NODE = /^(['"]?)v?(\d{1,2})(?:\.(?:\d+|x)){0,2}\1\s*(?:#.*)?$/;

// A test script that proves less than it seems to: the weekly job works, but say so. Not when the hints already name another command.
function weakTest(root, hints) {
  let scripts;
  try { scripts = parseJson(readFileSync(join(root, 'package.json'), 'utf8')).scripts; } catch { return ''; }
  if (/^ +test-command: /m.test(hints)) return '';
  const says = lintOnly(scripts) ? 'The test script only runs a linter or a type check. It only proves that this command still passes, not that the project works.\nSet test-command under `with:` in the file to one that runs your tests'
    : rewritesSnapshots(scripts) ? 'The test script rewrites its snapshots, so a changed snapshot does not fail.\nSet test-command under `with:` in the file to one that only compares them'
      : onlyMarked(scripts) ? 'The test script only runs tests marked `only`, so the others cannot fail.\nSet test-command under `with:` in the file to one that runs all your tests' : '';
  if (!says) return '';
  const own = ['test:unit', 'test:ci'].find((name) => usable(scripts[name]) && !rewritesSnapshots({ test: scripts[name] }) && !onlyMarked({ test: scripts[name] }));
  return `${says}${own ? `. For example:\n\n  test-command: npm run ${own}` : ', if you have one.'}\n\n`;
}

const LOCAL = /^(['"]?)(\.\/[^\s'"#]*)\1\s*(?:#.*)?$/;
/** The steps of a composite action in this repository, or undefined for any other. Symlinks are not followed. */
function actionSteps(root, uses) {
  const path = uses?.match(LOCAL)?.[2];
  const file = path && ['action.yml', 'action.yaml'].map((name) => join(root, path, name)).find((f) => existsSync(f));
  if (!file?.startsWith(root + sep) || realpathSync(file) !== file || !statSync(file).isFile() || statSync(file).size > 262144) return;
  const text = readFileSync(file, 'utf8');
  if (!/^ +using:\s*(['"]?)composite\1\s*(?:#.*)?$/m.test(text)) return;
  return plainJobs(text.replace(/^runs:.*$/m, 'jobs:\n x:'))[0]?.steps; // the layout of a job
}

/** How the repository's own CI runs its tests: found is { script, steps before it, setup before it, services, env, node: its one plain Node major }; pushOnly when no workflow names pull_request. Symlinks are not followed. */
function ciNeeds(root) {
  const found = [], tools = new Set(); // tools: installed by an action before the tests
  let pushOnly = true, tests = false, unread = false;
  try {
    const top = realpathSync(root);
    const dir = join(top, '.github', 'workflows');
    for (const name of readdirSync(dir)) {
      if (!/\.ya?ml$/.test(name) || name.startsWith('ringosec')) continue;
      const file = join(dir, name);
      try {
        const stat = statSync(file);
        if (realpathSync(file) !== file || !stat.isFile() || stat.size > 262144) { pushOnly = false; tests = unread = true; continue; }
        const text = readFileSync(file, 'utf8');
        if (text.includes('pull_request')) pushOnly = false;
        if (/(?<!la)test|jest|mocha/i.test(text)) tests = true; // `latest` is not one
        if (text.includes('working-directory')) unread = true; // plainJobs leaves those jobs out
        for (const job of plainJobs(text)) {
          const before = [], setup = [], nodes = [], own = [];
          for (const { run, env, node, uses } of job.steps.flatMap((s) => actionSteps(top, s.uses) ?? [s])) {
            if (/^['"]?\.\//.test(uses)) unread = true; // an action not read here: it may test
            if (DATABASE.test(uses)) setup.push('database');
            const tool = uses?.match(TOOL)?.slice(1).find(Boolean);
            if (tool) own.push(tool.toLowerCase());
            if (node !== undefined) nodes.push(node.match(NODE)?.[2]);
            for (const whole of run.join('\n').replace(/\\\n/g, ' ').split('\n').flatMap((l) => l.replace(/(^|\s)#.*/, '').split('&&')).map((c) => c.trim())) {
              const bare = whole.replace(VARIABLES, '');
              const command = usual(bare);
              const example = command.match(COPIES_ENV)?.[1];
              const known = example && git(root, ['ls-files', '--error-unmatch', '--', example]).status === 0 ? `cp ${example} .env` : preparation(command);
              if (known) before.push(known);
              setup.push(...Object.keys(SETUP).filter((k) => SETUP[k].test(command)));
              const script = TESTS.test(command) || (RUNNERS.test(command) && !CHANGED.test(command)) ? 'test' : command.match(NAMED_TESTS)?.[1];
              if (script || TOOL_TESTS.test(command)) own.forEach((t) => tools.add(t));
              if (!script && /(?<!la)test|jest|mocha/i.test(command)) unread = true;
              if (script) found.push({ script, bare, steps: [...before], setup: [...setup], services: job.services, system: job.system, container: job.container, env: job.env || env || bare !== whole, node: nodes.length === 1 ? nodes[0] : undefined });
            }
          }
        }
      } catch { pushOnly = false; tests = unread = true; } // one unreadable file says nothing
    }
  } catch {} // no workflows folder
  return { found, tools, tests, unread, pushOnly: pushOnly && found.length > 0 };
}

/** The workspaces of a project: folder, name, test script, and whether that script is a real one. */
export const membersOf = (root, manifest) => workspaceFiles(root, manifest).map((file) => {
  const { name, scripts } = parseJson(readFileSync(join(root, file), 'utf8'));
  const test = scripts?.test;
  return { folder: dirname(file), name, test, tests: typeof test === 'string' && !test.includes('no test specified') && !provesNothing(test) };
});

/** Whether `npm test --workspaces --if-present` is worth suggesting: a workspace has real tests, none has a script that
 * makes it fail or never end, and CI shows no sign of testing in a way of its own. */
function workspacesTest(root) {
  try {
    const members = membersOf(root, parseJson(readFileSync(join(root, 'package.json'), 'utf8')));
    const stops = ({ test }) => typeof test === 'string' && (test.includes('no test specified') || testScript({ test }).why === 'watch');
    return members.some((m) => m.tests) && !members.some(stops) && !ciNeeds(root).tests;
  } catch {
    return false; // a workspace pattern or package.json we cannot read
  }
}

/** The one test command the repository's CI runs, with the steps before it, for a project without a test script. Built from
 * known parts: from the workflow only the name of a real workspace folder is printed. Undefined when CI runs two, or one we do not know. */
function ciTest(root) {
  try {
    const manifest = parseJson(readFileSync(join(root, 'package.json'), 'utf8'));
    const members = membersOf(root, manifest);
    const ours = (bare) => {
      if (/^npx (?:vitest run|jest)$/.test(bare)) return bare;
      const flags = bare.match(/^npm (?:t|test|run(?:-script)? test) (.+)$/)?.[1].split(/\s+/);
      const rest = flags?.filter((f) => !HARMLESS.test(f)).join(' ');
      if (/^(?:--workspaces|-ws)$/.test(rest)) return members.some((m) => m.tests) ? `npm test --workspaces${flags.includes('--if-present') ? ' --if-present' : ''}` : undefined;
      const named = rest?.match(/^(?:-w|--workspace)[ =](\S+)$/)?.[1].replace(/^(['"])(.*)\1$/, '$2').replace(/^\.\//, '').replace(/\/$/, '');
      const member = named && members.find((m) => m.tests && (m.folder === named || m.name === named));
      return member && /^\w[\w./-]*$/.test(member.folder) ? `npm test -w ${member.folder}` : undefined;
    };
    const { found } = ciNeeds(root);
    const commands = new Set(found.map((f) => ours(f.bare)));
    const [command] = commands;
    if (!command || commands.size > 1) return;
    const steps = found.flatMap((f) => f.steps).filter((s) => !s.startsWith('npm run ') || typeof manifest.scripts?.[s.slice('npm run '.length)] === 'string');
    return [...new Set(steps), command].join(' && ');
  } catch {} // a workspace pattern or package.json we cannot read
}

const PUSH_ONLY = 'Your CI does not run on pull requests, so it will not check the weekly fix PR. To change that, add a `pull_request`\ntrigger under `on:` in the workflow that runs the tests.\n\n';
const NO_DATABASE = ' The weekly test job has no database or secrets: tests that need\nthem will stop every fix PR. `test-command:` under `with:` can name a command that runs without them.\n\n';
const SERVICES = `Your CI runs the tests with \`services:\`.${NO_DATABASE}`;
const ACTION = `Your CI starts a database with an action before the tests.${NO_DATABASE}`;
const ENV = 'Your CI sets environment variables for the tests. The weekly test job does not set them. If the tests need them, put\nthe ones that are not secret in `test-command:` under `with:`, for example `NAME=value npm test`.\n\n';
const APT = 'Your CI installs system packages before the tests. The weekly test job does not. If the tests need them, start\n`test-command:` under `with:` with the same `sudo apt-get install` command.\n\n';
const COMPOSE = 'Your CI starts `docker compose` before the tests. The weekly test job does not. If the tests need it, start\n`test-command:` under `with:` with `docker compose down -v && docker compose up -d --wait`: the job runs the tests more\nthan once, and containers stay up in between.\n\n';
const CONTAINER = 'Your CI starts a container with `docker run` before the tests. The weekly test job does not. If the tests need it, start\n`test-command:` under `with:` with the same command. The job runs the tests more than once and containers stay up in\nbetween, so remove the old one first with `docker rm -f`.\n\n';
const GLOBAL = 'Your CI installs a tool globally before the tests. The weekly test job does not. If the tests need it, add it to\ndevDependencies and commit that.\n\n';
const IDENTITY = 'Your CI sets a git name or email before the tests. The weekly test job has none, and git refuses to commit without them.\nIf the tests commit, start `test-command:` under `with:` with\n`git config --global user.name ci && git config --global user.email ci@example.com`.\n\n';
const PYTHON = 'Your CI installs Python packages before the tests. The weekly test job does not. If the tests need them, give it a\n`test-command:` under `with:` that runs only the tests that do not.\n\n';
const SERVER = 'Your CI starts a server before the tests. The weekly test job does not. If the tests need it, `test-command:` under\n`with:` has to start it, wait until it answers and stop it after the tests: the job runs them more than once.';
const needsTool = (tool) => `The test script starts with ${tool}, which your CI installs. The weekly test job does not have it: it has Node and\nwhat GitHub's ubuntu-latest image brings. Set \`test-command:\` under \`with:\` to a command that needs no other program.\n\n`;
const ELSEWHERE = 'Your CI runs the tests on Windows or macOS only. The weekly test job runs on ubuntu-latest: tests that need the other\nsystem will stop every fix PR.\n\n';
const INSIDE = 'Your CI runs the tests inside a `container:`. The weekly test job runs without it: tests that need something from\nthat image will stop every fix PR.\n\n';
const PEERS = 'Your CI installs with `--legacy-peer-deps`. The weekly test job runs plain `npm ci`. Add `legacy-peer-deps=true` to\n.npmrc and commit it.\n\n';
const FORCE = 'Your CI installs with `--force`. The weekly test job runs plain `npm ci`. If that fails with ERESOLVE, add\n`legacy-peer-deps=true` to .npmrc and commit it.\n\n';
const nodeHint = (major) => `Your CI tests on Node ${major}. Nothing in the repository names a version, so the weekly test job uses the newest LTS.\nTo test on the same one, commit a .nvmrc file that contains ${major}.\n\n`;
const quoted = (commands) => commands.map((c) => `\`${c}\``).join(' and ');
const addLine = (commands) => `Add this line under \`with:\` in the file:\n\n  test-command: ${commands.join(' && ')}\n\n`;

function ciHints(root) {
  const { found, tools, unread, pushOnly } = ciNeeds(root);
  let manifest;
  try { manifest = parseJson(readFileSync(join(root, 'package.json'), 'utf8')); } catch {}
  const scripts = manifest?.scripts;
  const has = (name) => typeof scripts?.[name] === 'string';
  // Another script only when CI runs that one and no other: with two, we cannot tell which one the weekly job needs.
  const [script, second] = new Set(found.map((f) => f.script));
  const name = found.some((f) => f.script === 'test') || second || !has(script) || provesNothing(scripts[script]) ? 'test' : script;
  const runs = found.filter((f) => f.script === name);
  const first = [...new Set(runs.flatMap((f) => f.steps))].filter((s) => !s.startsWith('npm run ') || has(s.slice('npm run '.length)));
  let line = '';
  if (has('test') && !noTest(root)) {
    // The test job starts with no browsers. --with-deps needs root: the job runs on ubuntu-latest, which has sudo.
    const browsers = !first.some((s) => GETS_BROWSERS.test(s)) && RUNS_PLAYWRIGHT.test(scripts[name])
      && !['postinstall', 'prepare', `pre${name}`, name].some((s) => GETS_BROWSERS.test(scripts[s]));
    const install = 'npx playwright install --with-deps';
    if (name !== 'test') line = `Your CI runs ${quoted([...first, `npm run ${name}`])}, not \`npm test\`. ${addLine([...first, `npm run ${name}`])}`;
    else if (first.length) line = `Your CI runs ${quoted(first)} before the tests. ${addLine([...first, 'npm test'])}`;
    if (browsers) {
      const run = name === 'test' ? 'npm test' : `npm run ${name}`;
      const ci = first.length || name !== 'test' ? `Your CI runs ${quoted(name === 'test' ? first : [...first, run])}. ` : '';
      line = `${ci}The tests run \`playwright test\`, and the weekly test job has no browsers. ${addLine([...first, install, run])}`;
    }
  }
  // Not when npm ci installs it: a script finds the project's own packages first.
  const needs = has(name) && [...tools].find((t) => STARTS[t].test(scripts[name].trim().replace(VARIABLES, '')) && !manifest.dependencies?.[t] && !manifest.devDependencies?.[t]);
  const setup = (kind) => runs.some((f) => f.setup.includes(kind));
  const read = (name) => { try { return readFileSync(join(root, name), 'utf8'); } catch { return ''; } };
  const npmrc = read('.npmrc');
  const peers = !/^\s*legacy-peer-deps\s*=\s*true\s*$/m.test(npmrc) && (setup('legacy') ? PEERS
    : setup('force') && !/^\s*force\s*=\s*true\s*$/m.test(npmrc) ? FORCE : '');
  // The places node/version.mjs looks in. Any mention counts, except in engines: only one major is used there, by the same pattern.
  const engines = manifest?.engines?.node;
  const oneMajor = typeof engines === 'string' && /^[v=^~]?\s*(\d+)(?:\.(?:\d+|x|\*)){0,2}$/i.test(engines.trim());
  const named = manifest?.volta?.node || oneMajor || read('.nvmrc') || read('.node-version') || /node/.test(read('.tool-versions') + read('mise.toml'));
  const [major, other] = new Set(runs.map((f) => f.node));
  const every = (key) => !unread && runs.length > 0 && runs.every((f) => f[key]);
  // The project's own server. After docker, wait-on waits for the container, which has a hint already.
  const playwright = runs.some((f) => RUNS_PLAYWRIGHT.test(f.bare)) || RUNS_PLAYWRIGHT.test(scripts?.[name]);
  const starts = OWN_SERVER.test(scripts?.[name]) || (playwright && ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].some((e) => read(`playwright.config.${e}`).includes('webServer')));
  const server = !starts && (setup('server') || (setup('waits') && !setup('compose') && !setup('container')));
  return `${needs ? needsTool(needs) : ''}${every('system') ? ELSEWHERE : every('container') ? INSIDE : ''}${peers || ''}${setup('apt') ? APT : ''}${setup('global') ? GLOBAL : ''}${setup('identity') ? IDENTITY : ''}${setup('python') ? PYTHON : ''}${setup('compose') ? COMPOSE : ''}${setup('container') ? CONTAINER : ''}${server ? `${SERVER}${line ? ' The line below is not enough on its own.' : ''}\n\n` : ''}${runs.some((f) => f.services) ? SERVICES : setup('database') ? ACTION : ''}${runs.some((f) => f.env) ? ENV : ''}${pushOnly ? PUSH_ONLY : ''}${major && !other && runs.every((f) => f.node) && !named ? nodeHint(major) : ''}${line}`;
}

const PRIVATE = 'This project installs packages that need a login. The weekly test job gets no secret, so it cannot open a fix PR here yet.\n\n';

// A locked package from a host that needs a login: one with a login in .npmrc, or GitHub Packages, which asks for
// one even for public npm packages. Nothing from either file is printed.
// npmjs.org is left out: a lockfile does not show whether a package there is private.
function needsLogin(project) {
  let npmrc = '';
  try { npmrc = readFileSync(join(project, '.npmrc'), 'utf8'); } catch { /* none: the lockfile can still say it */ }
  try {
    const hosts = npmrc.split('\n')
      .map((l) => l.match(/^\s*\/\/([^/\s]+)\/\S*:(_authToken|_auth|_password)\s*=/)?.[1].toLowerCase())
      .filter((host) => host && host !== 'registry.npmjs.org');
    const { packages } = parseJson(readFileSync(join(project, 'package-lock.json'), 'utf8'));
    const from = Object.values(packages).map((p) => String(p.resolved).match(/^https?:\/\/([^/]+)\//)?.[1].toLowerCase());
    return from.some((host) => host === 'npm.pkg.github.com' || hosts.includes(host)) ? PRIVATE : '';
  } catch {
    return ''; // no lockfile that can be read
  }
}

const NODE_RULE = 'This project only allows certain Node versions, and npm stops on any other. The weekly job runs the newest LTS unless .nvmrc or .node-version names one: add the version you use.\n\n';
const NPM_RULE = 'This project only allows certain npm versions (devEngines in package.json), and npm stops on any other. The weekly job uses the npm that comes with its Node version. If that one is not allowed, it opens no PR.\n\n';

// The runner's Node and npm are not known here, so this says what can happen. No value from the files is printed.
function engineRules(project, root) {
  const read = (folder, name) => { try { return readFileSync(join(folder, name), 'utf8'); } catch { return ''; } };
  let manifest;
  try { manifest = parseJson(read(project, 'package.json')); } catch { return ''; }
  const stops = (rule) => [rule].flat().some((r) => r && !['warn', 'ignore'].includes(r.onFail));
  const strict = /^\s*engine-strict\s*=\s*true\s*$/m.test(read(project, '.npmrc')) && manifest?.engines?.node;
  const named = manifest?.volta?.node || ['.nvmrc', '.node-version'].some((f) => read(project, f) || read(root, f));
  return `${!named && (strict || stops(manifest?.devEngines?.runtime)) ? NODE_RULE : ''}${stops(manifest?.devEngines?.packageManager) ? NPM_RULE : ''}`;
}

const git = (cwd, args, input) => spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 1 << 28 });

// The default branch: origin's, else the current one, unless the repo has a main or master. Unknown when HEAD is detached.
// Other tools that open dependency PRs, found by their config file. Only our own fixed names are printed, nothing from the files.
const BOTS = ['.github/dependabot.yml', '.github/dependabot.yaml', 'renovate.json', 'renovate.jsonc', 'renovate.json5', '.renovaterc', '.renovaterc.json', '.renovaterc.jsonc', '.renovaterc.json5',
  '.github/renovate.json', '.github/renovate.jsonc', '.github/renovate.json5'];
function otherBots(root) {
  const tracked = git(root, ['ls-files', '-z', '--', ...BOTS]).stdout?.split('\0') ?? [];
  const found = BOTS.filter((file) => {
    if (!tracked.includes(file)) return false;
    if (!file.includes('dependabot')) return true;
    try { return /^[ \t]*(?:-[ \t]+)?package-ecosystem[ \t]*:[ \t]*(["']?)npm\1[ \t]*(?:#.*)?$/m.test(readFileSync(join(root, file), 'utf8').replaceAll('\r', '')); } catch { return false; }
  });
  return found.length ? `${quoted(found)} may open a PR for the same package: https://github.com/ringosec/scan/blob/main/docs/weekly-fix.md#next-to-dependabot-or-renovate\n\n` : '';
}

function defaultBranch(root) {
  const usual = ['heads', 'remotes/origin'].flatMap((d) => [`refs/${d}/main`, `refs/${d}/master`]);
  return originBranch(root) ?? (git(root, ['for-each-ref', ...usual]).stdout ? undefined : pointsTo(root, 'HEAD', 'refs/heads/'));
}

/** The default branch of origin as this clone knows it; undefined when it does not. */
export const originBranch = (root) => pointsTo(root, 'refs/remotes/origin/HEAD', 'refs/remotes/origin/');

function pointsTo(root, ref, prefix) {
  const found = git(root, ['symbolic-ref', '-q', ref]).stdout.replace(/\n$/, '');
  if (found.startsWith(prefix)) return found.slice(prefix.length);
}

const byHand = (key) => `Your default branch has a name this file cannot hold. Add it under ${key} by hand.\n\n`;

// The CI file with its push filter on the default branch. The name is untrusted: it is escaped for GitHub's
// filter patterns (Azure has no escapes), then for single-quoted YAML. main and master are in the file already.
function onBranch(text, branch, azure) {
  if (!branch || branch === 'main' || branch === 'master') return { text, note: '' };
  // Both read ${{ as an expression, YAML takes no such characters, and U+FFFD is a byte that was not UTF-8.
  if (/\$\{\{|[\p{Cc}\p{Cf}\u2028\u2029\uFFFD]/u.test(branch)) return { text, note: byHand(azure ? '`trigger:`' : '`push:` > `branches:`') };
  const pattern = (azure ? branch : branch.replace(/^!|[*?+[\]\\]/g, '\\$&')).replaceAll("'", "''");
  return { text: text.replace('[main, master]', () => `['${pattern}']`), note: '' };
}

const PROJECT = ['package.json', ...LOCKS];

/** Why the weekly workflow cannot take this folder as its `path`, or undefined. */
function refused(folder) {
  const parts = folder.toLowerCase().split('/');
  if (/[\p{Cc}\u2028\u2029]/u.test(folder)) return 'it has a control character';
  if (folder.includes('\\')) return 'it has a backslash';
  if (folder !== folder.trim()) return 'it has a space at its start or end, which the workflow trims';
  if (folder.includes('${{')) return 'GitHub reads ${{ in a workflow as an expression';
  if (parts.includes('node_modules') || parts.includes('.git')) return 'it is inside node_modules or .git';
}

export const shell = (s) => (/^[\w./][\w./-]*$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** An npm project with no lockfile anywhere, so making one is the next step. */
function noLock(e, root, project) {
  if (!e.message.startsWith('no package-lock.json') || !has(project, 'package.json')) return false;
  const names = [...LOCKS, 'bun.lock', 'bun.lockb'];
  if (names.some((f) => has(root, f)) || lockFolders(root, names).length) return false;
  if (git(project, ['check-ignore', '-q', 'package-lock.json']).status === 0) return false;
  try {
    return /^npm(@|$)/.test(parseJson(readFileSync(join(project, 'package.json'), 'utf8')).packageManager ?? 'npm');
  } catch {
    return false; // a package.json that cannot be read: npm would stop on it too
  }
}

// For a repo with no lockfile at the top: tracked folders that have one. Their names are untrusted.
function elsewhere(root, cwd) {
  if (LOCKS.some((f) => existsSync(join(root, f)))) return '';
  const folders = git(root, ['ls-files', '-z', '--', '*/package-lock.json']).stdout.split('\0').filter(Boolean)
    .map((f) => dirname(f)).filter((f) => !refused(f) && !/\p{Cf}/u.test(f)).slice(0, 3);
  if (!folders.length) return '';
  const commands = folders.map((f) => {
    const from = relative(realpathSync(cwd), join(realpathSync(root), f)) || '.';
    return `  ringosec init --fix ${shell(from.startsWith('-') ? `./${from}` : from)}`;
  });
  return `\n\nThese folders have a package-lock.json:\n${folders.map((f) => `  ${f}`).join('\n')}\n\nFor each one, run:\n${commands.join('\n')}`;
}

// A workflow without what is the owner's to choose (these settings, and a `with:` left empty by them) or
// does nothing (comments, which init words differently from one version to the next).
function shared(text) {
  let inside = -1; // the indent of a setting whose value goes on over the next lines
  return text.replaceAll('\r\n', '\n').split('\n').filter((line) => {
    const indent = line.search(/\S/);
    if (inside >= 0 && (indent > inside || indent < 0)) return false;
    inside = /^\s*(dry-run|path|test-command|fail-on):/.test(line) ? indent : -1;
    return inside < 0 && !/^( {4}with:\s*$|\s*#)/.test(line);
  }).join('\n').trimEnd() + '\n';
}

// The folder a job's `with:` names, or null when it cannot be read from the text.
function jobPath(body) {
  if (/^ {4}with:[ \t]*[^ \t\n#]/m.test(body)) return null; // { flow style }
  const found = body.match(/^[ \t]+['"]?path['"]?[ \t]*:.*$/gm) ?? [];
  if (!found.length) return '.';
  const value = found.length === 1 && found[0].match(/^ {6}path:[ \t]+(?:'((?:[^']|'')*)'|"([^"\\]*)"|([^\s'"#[\]{}&*!|>%@`$][^#]*?))[ \t]*(?:[ \t]#.*)?$/);
  if (!value) return null;
  const path = value[1]?.replaceAll("''", "'") ?? value[2] ?? value[3];
  // Only GitHub knows what an expression says, and YAML reads a bare 010 or null as something else than text.
  if (!path || path.includes('${{') || (value[3] && (!Number.isNaN(Number(path)) || /^(true|false|null|~)$/i.test(path)))) return null;
  return posix.join('.', path, '.');
}

const CALL = /ringosec\/scan\/\.github\/workflows\/fix\.yml@/;

// The jobs of a workflow, read as text: two spaces in, under a plain `jobs:`. `safe` says a job may be added
// after the last line: nothing follows the jobs and every one of them was understood.
function readJobs(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const start = lines.findIndex((l) => /^jobs:[ \t]*(#.*)?\r?\n?$/.test(l));
  const jobs = [];
  let safe = start >= 0;
  let end = safe ? start + 1 : lines.length;
  for (; end < lines.length && !/^[^\s#]/.test(lines[end]); end++) {
    const line = lines[end].replace(/\r?\n$/, '');
    const name = line.match(/^ {2}([^\s#][^:]*):[ \t]*(#.*)?$/)?.[1];
    if (name) jobs.push({ name: name.replace(/^(['"])(.*)\1$/, '$2'), from: end, to: end + 1 });
    else if (/^\s*[^\s#]/.test(line)) {
      if (!jobs.length || !line.startsWith('   ')) safe = false;
      if (jobs.length) jobs.at(-1).to = end + 1;
    }
  }
  for (const job of jobs) {
    job.body = lines.slice(job.from + 1, job.to).join('').replaceAll('\r', '');
    const fix = job.body.split('\n').some((l) => /^ {4}uses:/.test(l) && CALL.test(l));
    job.path = fix ? jobPath(job.body) : undefined;
  }
  safe &&= end === lines.length && jobs.some((j) => j.path !== undefined) && jobs.every((j) => j.path !== null);
  return { lines, start, end, jobs, safe };
}

// A plain `dry-run: true` in a job, and nothing else: an expression is only known on GitHub.
const drills = (job) => {
  const found = job.body.match(/^[ \t]+['"]?dry-run['"]?[ \t]*:.*$/gm) ?? [];
  return found.length === 1 && /^ {6}dry-run:[ \t]+true[ \t]*(#.*)?$/i.test(found[0]);
};
const openIt = (file) => `change \`dry-run\` to false in ${file}`;

/** The step that gets a set-up weekly fix to open pull requests, or null when it is no dry run for this folder. */
export function leaveDryRun(root, folder) {
  const dir = '.github/workflows';
  let names;
  try {
    names = readdirSync(join(root, dir), { withFileTypes: true }).filter((f) => f.isFile() && /\.ya?ml$/.test(f.name)).map((f) => f.name).sort();
  } catch {
    return null;
  }
  const jobs = names.flatMap((name) => readJobs(readFileSync(join(root, dir, name), 'utf8')).jobs
    .filter((j) => j.path === folder).map((j) => ({ file: `${dir}/${name}`, dry: drills(j) })));
  return jobs.length && jobs.every((j) => j.dry) ? openIt(jobs[0].file) : null;
}

// The weekly fix file is there: compare the job for this folder, or add one. Text is only ever added at
// the end, so what the owner wrote stays byte for byte.
function addJob(root, file, yours, ours, folder) {
  // Not a file with our job in it: show how it differs.
  if (!CALL.test(yours)) return existing(file, yours, ours);
  const { lines, start, end, jobs, safe } = readJobs(yours);
  const mine = jobs.find((j) => j.path === folder);
  if (mine) {
    // With other jobs beside it, only this one is compared, under the name init gives it.
    const view = jobs.length > 1 ? [...lines.slice(0, start + 1), '  fix:\n', ...lines.slice(mine.from + 1, mine.to), ...lines.slice(end)].join('') : yours;
    const result = existing(file, yours, ours, view);
    if (result.code === 0 && drills(mine)) result.out += `\n\nIt is still a dry run, so it opens no pull request. To have it open one, ${openIt(file)}.`;
    return result;
  }

  const taken = new Set(jobs.map((j) => j.name.toLowerCase()));
  const base = `fix-${folder === '.' ? 'root' : folder.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  const job = ours.slice(ours.indexOf('  fix:\n')).replace('fix', name);
  if (!safe || !lstatSync(join(root, file)).isFile()) {
    return { out: `${file} cannot be changed safely, so nothing was written. If it has no job for ${JSON.stringify(folder)}, add this one under \`jobs:\`:\n\n${job}`, code: 2 };
  }
  const eol = yours.includes('\r\n') ? '\r\n' : '\n';
  appendFileSync(join(root, file), `${yours.endsWith('\n') ? '' : eol}${job.replaceAll('\n', eol)}`);
  return { added: job };
}

/** What to say about a file that is already there. Yours is never written to. `view` is the part compared. */
function existing(file, yours, ours, view = yours) {
  const same = 'Nothing was changed.';
  if (view === ours) return { out: `${file} is already set up. ${same}`, code: 0 };
  // Offline, so a commit that is not RINGO is another one, not an older one.
  const lines = [];
  yours.split('\n').forEach((line, i) => {
    const pin = line.match(/uses:\s*['"]?ringosec\/scan[\w./-]*@([0-9a-f]{40})\b/)?.[1];
    if (pin && pin !== RINGO) lines.push(`${file}:${i + 1} uses another Ringo commit. To get this version, change it there:\n  from ${pin}\n  to   ${RINGO}`);
  });
  const a = shared(view).replace(/(ringosec\/scan[\w./-]*@)[0-9a-f]{40}\b([ \t]+#.*)?/g, `$1${RINGO}`);
  const b = shared(ours);
  if (a === b && !lines.length) return { out: `${file} is up to date; only your own settings or comments differ. ${same}`, code: 0 };
  const start = lines.length ? `${lines.join('\n')}\n\nNothing was written.` : `${file} already exists, so nothing was written.`;
  if (a === b) return { out: start, code: 2 };
  const tmp = mkdtempSync(join(tmpdir(), 'ringosec-init-'));
  try {
    writeFileSync(join(tmp, 'yours'), a);
    writeFileSync(join(tmp, 'init'), b);
    const diff = git(tmp, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', 'yours', 'init']).stdout;
    return { out: `${start} ${lines.length ? 'Other differences, yours' : 'Yours'} (-) against what init writes (+):\n\n${diff}`, code: 2 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// People with two GitHub accounts name the host in ~/.ssh/config (git@github.com-work:acme/app.git), so ssh is asked for the
// real one. `ssh -G` reads the config and connects to nothing. A host that starts with a dash is never passed on.
function onGitHub(url) {
  if (/(^|[@/.])github\.com[:/]/.test(url)) return true;
  const host = (/^ssh:\/\/(?:[^@/]*@)?([^-:/@][^:/@]*)/.exec(url) ?? /^(?:[^@/:]*@)?([^-:/@][^:/@]*):(?!\/\/)/.exec(url))?.[1];
  if (!host) return false;
  const asked = spawnSync('ssh', ['-G', '--', host], { encoding: 'utf8', timeout: 5000 });
  return asked.status === 0 && /^hostname (ssh\.)?github\.com$/im.test(asked.stdout);
}

/** Returns what to print and the exit status. With `dry`, stops before the file is written, so exit 0 means it would be. */
export function init(dir, { fix = false, dry = false } = {}) {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new Error(`${dir} is not in a git repository; run \`ringosec init\` inside one`);
  const root = top.stdout.replace(/\n$/, '');
  const remote = git(root, ['remote', 'get-url', 'origin']);
  // A .github folder counts too, for an alias that ssh cannot tell us about here.
  if (remote.status === 0 && !existsSync(join(root, '.github')) && !onGitHub(remote.stdout.trim())) {
    if (fix) return { out: "The weekly fix runs on github.com only for now, and this repository's origin is elsewhere. No file was written. `ringosec init` sets up the scan here.", code: 2 };
    return otherCi(root, remote.stdout.trim());
  }

  // On GitHub, but built by Jenkins.
  if (!fix && has(root, 'Jenkinsfile') && !has(root, '.github')) return otherCi(root, '');

  // New files count too: they may be committed along with the workflow.
  const files = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).stdout.split('\0');
  const npmProject = files.some((f) => /(^|\/)package\.json$/.test(f));
  if (fix && !npmProject) return { out: 'The weekly fix works on npm projects only, and there is no package.json in this repository. No file was written.', code: 2 };

  let { file, text, next } = fix ? FIX : SCAN;
  let project = root; // the folder with the package.json and lockfile the weekly run uses
  let note = '';
  let folderPath = '.'; // the folder the weekly fix's job is for
  if (!fix) ({ text, note } = onBranch(text, defaultBranch(root)));
  if (!fix && !npmProject && !files.some((f) => /\.[cm]?[jt]sx?$/.test(f))) note += 'No JavaScript or TypeScript file was found in this repository, and the scan reads nothing else.\n\n';
  // What the weekly run would refuse, said before there is a file to commit.
  if (fix) {
    // The folder named, from the top. One with no package.json or lockfile of its own is not a project.
    const named = git(dir, ['rev-parse', '--show-prefix']).stdout.replace(/\/?\n$/, '');
    const folder = PROJECT.some((f) => existsSync(join(root, named, f))) ? named : '';
    try {
      project = lockDir(root, folder || '.');
      readLockfile(project);
    } catch (e) {
      // The file is there and npm can write it again.
      const old = e.message.startsWith('lockfileVersion') || (e.message.startsWith('package-lock.json is not valid JSON') && has(project, 'package.json'));
      const step = old || noLock(e, root, project) ? ` To go on, ${RELOCK},${old ? '' : ' commit package-lock.json,'} then \`ringosec init --fix\` again.` : '';
      return { out: `${e.message.replace(/\s+/g, ' ')}. No file was written.${step}${folder ? '' : elsewhere(root, dir)}`, code: 2 };
    }
    const path = relative(realpathSync(root), realpathSync(project)).split(sep).join('/');
    folderPath = path || '.';
    if (path) {
      const why = refused(path);
      if (why) return { out: `The weekly fix cannot use the folder ${JSON.stringify(path)}: ${why}. Rename it. No file was written.`, code: 2 };
      // Single-quoted YAML has one escape: a doubled quote. A function, so `$` in the name stays as it is.
      text = text.replace('    with:\n', (line) => `${line}      path: '${path.replaceAll("'", "''")}'\n`);
    }
    // The weekly run reads a clone, so it has only what is in git. check-ignore says no for a tracked file.
    const lock = `${path ? `${path}/` : ''}package-lock.json`;
    if (git(project, ['check-ignore', '-q', 'package-lock.json']).status === 0) {
      return { out: `git ignores ${lock}, so the weekly run would not find it. No file was written. Take it out of .gitignore, commit it, then run \`ringosec init --fix\` again.`, code: 2 };
    }
    if (git(project, ['ls-files', '--error-unmatch', 'package-lock.json']).status !== 0) {
      note = `${lock} is not in git yet. Commit it too: the weekly run reads it from there.\n\n`;
    }
    // Planning's own check, for git and file dependencies. Without a package.json, the warning below covers it.
    if (has(project, 'package.json')) {
      try {
        readProject(root, path || '.');
      } catch (e) {
        return { out: `${e.message.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '')}. No file was written.`, code: 2 };
      }
    }
  }

  if (dry) return { out: '', code: 0 };
  const path = join(root, file);
  let added;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, text, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const yours = readFileSync(path, 'utf8');
    if (!fix) return existing(file, yours, text);
    const result = addJob(root, file, yours, text, folderPath);
    if (!result.added) return result;
    added = result.added;
  }
  // The repository's workflows are about the folder at its top.
  const missing = fix ? notCheckedOut(root, true) : '';
  const atTop = project === root || realpathSync(project) === realpathSync(root);
  const hints = fix && atTop ? ciHints(root) : '';
  const warn = note + (fix ? needsLogin(project) + engineRules(project, root) + noTest(project, atTop) + weakTest(project, hints) + hints + otherBots(root) + (missing && `${missing}.\n\n`) : '');
  const did = added ? `Added a job to ${file}:\n\n${added}` : `Wrote ${file}:\n\n${text}`;
  return { out: `${did}\n${warn}${next}`, code: 0 };
}
