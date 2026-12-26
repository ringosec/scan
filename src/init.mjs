// `ringosec init [--fix]`: write the workflow that runs the scan, or the weekly fix. GitLab, Bitbucket, Azure and Jenkins get the scan. No commit, no push, no overwrite, no network.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { LOCKS, readLockfile, RELOCK } from './advisories.mjs';
import { folderName } from './fix/open.mjs';
import { lockDir } from './fix/plan.mjs';
import { readProject } from './fix/resolve.mjs';

// Third parties and our Action are pinned by full commit SHA. Bump by hand, with the version comment.
// RINGO is the commit the v1 tag points at.
const RINGO = '5b40b5de7db7d4a64437c12a99470bd6e461a5fa';
const SCAN = {
  file: '.github/workflows/ringosec.yml',
  text: `# Written by \`ringosec init\`. Scans the JS and TS code on each pull request (not the lockfile).
# Findings show on the run and, where code scanning is on, in the Security tab.
# The job does not fail on findings. Set fail-on to finding when you want it to.
name: ringosec
on:
  pull_request:
  push:
    branches: [main, master]
permissions:
  contents: read
jobs:
  scan:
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
  next: 'Nothing was committed. Commit the file and push it; the next pull request gets a scan.',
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
    uses: ringosec/scan/.github/workflows/fix.yml@${RINGO}
    with:
      dry-run: true
`,
  next: `Nothing was committed.

Change one setting: repository Settings > Actions > General > turn on
"Allow GitHub Actions to create and approve pull requests". An organization can lock it; then an
organization owner has to turn it on.

Then commit the file to your default branch, start the workflow by hand (Actions > ringosec fix >
Run workflow) and read the pull request it would open. Change dry-run to false to have it opened.

In a public repository, GitHub turns off scheduled workflows after 60 days without repository
activity. Turn it on again in the Actions tab (ringosec fix > Enable workflow):
https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows`,
};

// Other CI tools run the CLI. CLI is a commit on main whose scan reads pnpm and Yarn lockfiles too. Bump by hand.
const CLI = 'bd01f682c1a7b5d43382ce79035b40479d02bfc4';
const PACKAGE = `"github:ringosec/scan#${CLI}"`;
// A failed npm install exits 1, the same as findings, so the install and the scan are told apart.
const RUN = `npm install -g ${PACKAGE} && { ringosec scan || [ $? -eq 1 ]; }`;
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
    - npm install -g ${PACKAGE} || exit 2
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
      def code = sh(returnStatus: true, script: 'd=$(mktemp -d) && npm install -g --prefix "$d" ${PACKAGE} || exit 2; "$d/bin/ringosec" scan')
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

// The CI file for the host, or what to paste when the repository already has one.
function otherCi(root, remote) {
  const found = OTHER.find((c) => has(root, c.file));
  if (!found && has(root, 'Jenkinsfile')) return { out: `Add this stage to your Jenkinsfile. The agent needs Node 20.19 or later and git:\n\n${JENKINS_STAGE}\nFindings mark the build unstable; a check that could not run fails it. No file was written.`, code: 0 };
  const ci = found ?? OTHER.find((c) => c.at.test(remote));
  if (!ci) return { out: RECIPE, code: 0 };
  const path = join(root, ci.file);
  // Only the Azure file names a branch: GitLab has a variable for it, Bitbucket runs on pull requests.
  const { text, note } = ci.text.includes('[main, master]') ? onBranch(ci.text, defaultBranch(root), true) : { text: ci.text, note: '' };
  try {
    writeFileSync(path, text, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (readFileSync(path, 'utf8').includes('github:ringosec/scan')) return { out: `${ci.file} already runs ringosec. Nothing was changed.`, code: 0 };
    return { out: `${ci.file} already exists, so nothing was written. ${ci.where}:\n\n${ci.add}\n${SHOWN}`, code: 0 };
  }
  return { out: `Wrote ${ci.file}:\n\n${text}\n${note}${ci.next ?? NEXT}`, code: 0 };
}

const NO_TEST = 'This repository has no test script, so no pull request can be opened yet. Set test-command under `with:` in the file.';

// A script of only echo, true, : or exit 0 tests nothing. Anything else, a pipe or $(...) included, may be a real one.
const NOTHING = /^\s*(?:(?:echo(?:[ \t]+(?:"[^"`$\\]*"|'[^']*'|[^\s"'`$\\&|;<>()]+))*|true|:|exit 0)[ \t]*(?:&&|;|$)\s*)+$/;

// The same rules as try/try.sh. Only these fixed names are ever printed: package.json is untrusted text.
function noTest(root) {
  let scripts;
  try {
    scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
    if (scripts?.test && !scripts.test.includes('no test specified') && (scripts.pretest || scripts.posttest || !NOTHING.test(scripts.test))) return '';
  } catch {
    return `${NO_TEST}\n\n`;
  }
  const other = ['build', 'typecheck', 'check'].find((name) => scripts?.[name] && typeof scripts[name] === 'string');
  if (!other) return `${NO_TEST}\n\n`;
  return `${NO_TEST} For example:

  test-command: npm run ${other}

It only proves that this command still passes, not that the project works.

`;
}

// The jobs of a workflow in the plain layout: block style, `run:` on one line or in a `|` block. Anything
// else is not read. No YAML parser: what cannot be told from the lines says nothing.
function plainJobs(text) {
  const jobs = [];
  let inJobs = false, jobAt, job, keyAt, key, itemAt, blockAt;
  for (const line of text.split(/\r?\n/)) {
    const at = line.search(/\S/);
    if (blockAt !== undefined) {
      if (at < 0 || at > blockAt.column) { if (blockAt.read && at >= 0) job.run.push(line); continue; }
      blockAt = undefined;
    }
    if (at < 0 || line[at] === '#') continue;
    if (at === 0) { inJobs = /^jobs:\s*(#.*)?$/.test(line); job = jobAt = undefined; continue; }
    if (!inJobs) continue;
    jobAt ??= at;
    if (at <= jobAt) { jobs.push((job = { run: [] })); keyAt = key = undefined; continue; }
    if (!job) continue;
    keyAt ??= at;
    if (at === keyAt && line[at] !== '-') {
      key = line.slice(at).match(/^([\w-]+):/)?.[1];
      itemAt = undefined;
      if (key === 'services') job.services = true;
    }
    const [, lead, name, value] = line.match(/^(\s*(?:-\s+)?)([\w-]+):\s*(.*)$/) ?? [];
    if (key === 'steps' && line[at] === '-') itemAt ??= at;
    const block = /^[|>][+-]?\d*\s*(#.*)?$/.test(value ?? '');
    const run = key === 'steps' && name === 'run' && itemAt !== undefined && lead.length === itemAt + 2;
    if (block) blockAt = { column: lead.length, read: run && value[0] === '|' };
    else if (run) job.run.push(value);
  }
  return jobs;
}

// Only these exact commands count, so nothing from the workflow is ever printed.
const TESTS = /^(npm (run )?test|npm t|(pnpm|yarn)( run)? test)( |$)/;
const BUILDS = /^(npm run|(pnpm|yarn)( run)?) build$/;

/** What the repository's own test jobs have that the weekly one does not. Symlinks are not followed. */
function ciNeeds(root) {
  const needs = {};
  try {
    const dir = join(realpathSync(root), '.github', 'workflows');
    for (const name of readdirSync(dir)) {
      if (!/\.ya?ml$/.test(name) || name.startsWith('ringosec')) continue;
      const file = join(dir, name);
      try {
        const stat = statSync(file);
        if (realpathSync(file) !== file || !stat.isFile() || stat.size > 262144) continue;
        const text = readFileSync(file, 'utf8');
        // A job that runs in another folder tests something else.
        if (text.includes('ringosec/scan') || text.includes('working-directory')) continue;
        for (const job of plainJobs(text)) {
          let built = false;
          for (const command of job.run.flatMap((l) => l.replace(/(^|\s)#.*/, '').split('&&')).map((c) => c.trim())) {
            if (BUILDS.test(command)) built = true;
            if (!TESTS.test(command)) continue;
            needs.services ||= job.services;
            needs.build ||= built;
          }
        }
      } catch {} // one unreadable file says nothing
    }
  } catch {} // no workflows folder
  return needs;
}

const SERVICES = 'Your CI runs the tests with `services:`. The weekly test job has no database or secrets: tests that need\nthem will stop every fix PR. `test-command:` under `with:` can name a command that runs without them.\n\n';
const BUILD_FIRST = 'Your CI runs `npm run build` before the tests. Add this line under `with:` in the file:\n\n  test-command: npm run build && npm test\n\n';

function ciHints(root) {
  const { services, build } = ciNeeds(root);
  let scripts;
  try {
    scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
  } catch {}
  const both = ['build', 'test'].every((name) => typeof scripts?.[name] === 'string');
  return `${services ? SERVICES : ''}${build && both && !noTest(root) ? BUILD_FIRST : ''}`;
}

const PRIVATE = 'This project installs packages that need a login. The weekly test job gets no secret, so it cannot open a fix PR here yet.\n\n';

// A login in .npmrc for a host, and a locked package from that host. Nothing from either file is printed.
// npmjs.org is left out: a lockfile does not show whether a package there is private.
function needsLogin(project) {
  try {
    const hosts = readFileSync(join(project, '.npmrc'), 'utf8').split('\n')
      .map((l) => l.match(/^\s*\/\/([^/\s]+)\/\S*:(_authToken|_auth|_password)\s*=/)?.[1].toLowerCase())
      .filter((host) => host && host !== 'registry.npmjs.org');
    const { packages } = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
    const from = Object.values(packages).map((p) => String(p.resolved).match(/^https?:\/\/([^/]+)\//)?.[1].toLowerCase());
    return from.some((host) => hosts.includes(host)) ? PRIVATE : '';
  } catch {
    return ''; // no .npmrc
  }
}

const NODE_RULE = 'This project only allows certain Node versions, and npm stops on any other. The weekly job runs the newest LTS unless .nvmrc or .node-version names one: add the version you use.\n\n';
const NPM_RULE = 'This project only allows certain npm versions (devEngines in package.json), and npm stops on any other. The weekly job uses the npm that comes with its Node version. If that one is not allowed, it opens no PR.\n\n';

// The runner's Node and npm are not known here, so this says what can happen. No value from the files is printed.
function engineRules(project, root) {
  const read = (folder, name) => { try { return readFileSync(join(folder, name), 'utf8'); } catch { return ''; } };
  let manifest;
  try { manifest = JSON.parse(read(project, 'package.json')); } catch { return ''; }
  const stops = (rule) => [rule].flat().some((r) => r && !['warn', 'ignore'].includes(r.onFail));
  const strict = /^\s*engine-strict\s*=\s*true\s*$/m.test(read(project, '.npmrc')) && manifest?.engines?.node;
  const named = manifest?.volta?.node || ['.nvmrc', '.node-version'].some((f) => read(project, f) || read(root, f));
  return `${!named && (strict || stops(manifest?.devEngines?.runtime)) ? NODE_RULE : ''}${stops(manifest?.devEngines?.packageManager) ? NPM_RULE : ''}`;
}

const git = (cwd, args, input) => spawnSync('git', args, { cwd, input, encoding: 'utf8' });

// The default branch: origin's, else the current one, unless the repo has a main or master. Unknown when HEAD is detached.
function defaultBranch(root) {
  const usual = ['heads', 'remotes/origin'].flatMap((d) => [`refs/${d}/main`, `refs/${d}/master`]);
  for (const [ref, prefix] of [['refs/remotes/origin/HEAD', 'refs/remotes/origin/'], ['HEAD', 'refs/heads/']]) {
    if (ref === 'HEAD' && git(root, ['for-each-ref', ...usual]).stdout) return;
    const found = git(root, ['symbolic-ref', '-q', ref]).stdout.replace(/\n$/, '');
    if (found.startsWith(prefix)) return found.slice(prefix.length);
  }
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

const PROJECT = ['package.json', 'npm-shrinkwrap.json', ...LOCKS];

/** Why the weekly workflow cannot take this folder as its `path`, or undefined. */
function refused(folder) {
  const parts = folder.toLowerCase().split('/');
  if (/[\p{Cc}\u2028\u2029]/u.test(folder)) return 'it has a control character';
  if (folder.includes('\\')) return 'it has a backslash';
  if (folder !== folder.trim()) return 'it has a space at its start or end, which the workflow trims';
  if (folder.includes('${{')) return 'GitHub reads ${{ in a workflow as an expression';
  if (parts.includes('node_modules') || parts.includes('.git')) return 'it is inside node_modules or .git';
}

const shell = (s) => (/^[\w./][\w./-]*$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

// For a repo with no lockfile at the top: tracked folders that have one. Their names are untrusted.
function elsewhere(root, cwd) {
  if (LOCKS.some((f) => existsSync(join(root, f)))) return '';
  const folders = git(root, ['ls-files', '-z', '--', '*/package-lock.json']).stdout.split('\0').filter(Boolean)
    .map((f) => dirname(f)).filter((f) => !refused(f) && !/\p{Cf}/u.test(f)).slice(0, 3);
  if (!folders.length) return '';
  let first = relative(realpathSync(cwd), join(realpathSync(root), folders[0])) || '.';
  if (first.startsWith('-')) first = `./${first}`;
  return `\n\nThese folders have a package-lock.json:\n${folders.map((f) => `  ${f}`).join('\n')}\n\nFor the first one:\n  ringosec init --fix ${shell(first)}`;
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

/** The folder each weekly fix job in this workflow is for: '' for the top, null when it cannot be read for sure. */
function folders(text) {
  const lines = text.split(/\r?\n/).map((l) => (/^\s*#/.test(l) ? '' : l));
  const indent = (i) => lines[i].search(/\S/);
  // The lines after `from`, in one direction, that are indented by at least `least`.
  const reach = (from, step, least) => {
    let i = from + step;
    while (i in lines && (indent(i) < 0 || indent(i) >= least)) i += step;
    return i;
  };
  return lines.flatMap((line, at) => {
    if (!/^\s*uses:\s*['"]?ringosec\/scan\/\.github\/workflows\/fix\.yml@/.test(line)) return [];
    const job = indent(at);
    let i = reach(at, -1, job) + 1;
    const end = reach(at, 1, job);
    while (i < end && !(indent(i) === job && /^\s*with\s*:/.test(lines[i]))) i++;
    if (i === end) return [''];
    if (!/^\s*with:\s*(#.*)?$/.test(lines[i])) return [null];
    const last = reach(i, 1, job + 1);
    const settings = lines.slice(i + 1, last).filter(Boolean);
    const level = Math.min(...settings.map((l) => l.search(/\S/)).filter((n) => n >= 0));
    const path = settings.find((l) => l.search(/\S/) === level && /^\s*['"]?path['"]?\s*:/.test(l));
    if (!path) return [''];
    const [, single, double, plain] = path.match(/^\s*path:\s+(?:'((?:[^']|'')+)'|"([^"\\]+)"|([\w./][\w./@-]*))\s*(?:\s#.*)?$/) ?? [];
    const value = single?.replaceAll("''", "'") ?? double ?? plain;
    // YAML reads a bare 010 or null as something else than text.
    if (!value || value.includes('${{') || (plain && (!Number.isNaN(Number(plain)) || /^(true|false|null)$/i.test(plain)))) return [null];
    return [folderName(value)];
  });
}

/** What to say about a file that is already there. Yours is never written to. */
function existing(file, yours, ours) {
  const same = 'Nothing was changed.';
  if (yours === ours) return { out: `${file} is already set up. ${same}`, code: 0 };
  const [asked] = folders(ours);
  const has = folders(yours);
  if (asked !== undefined && has.length && !has.includes(asked)) {
    const name = (f) => (f ? JSON.stringify(f).replace(/[\p{Cc}\p{Cf}]/gu, '') : 'the top folder');
    const what = has.includes(null)
      ? `covers a folder that Ringo cannot read for sure, so it may not cover ${name(asked)}`
      : `covers ${has.map(name).join(' and ')}. It does not cover ${name(asked)}`;
    return { out: `${file} ${what}. ${same}\nThe weekly fix handles one folder per repository for now: the one in \`path:\` under \`with:\`, or the top folder without it.`, code: 2 };
  }
  // Offline, so a commit that is not RINGO is another one, not an older one.
  const lines = [];
  yours.split('\n').forEach((line, i) => {
    const pin = line.match(/uses:\s*['"]?ringosec\/scan[\w./-]*@([0-9a-f]{40})\b/)?.[1];
    if (pin && pin !== RINGO) lines.push(`${file}:${i + 1} uses another Ringo commit. To get this version, change it there:\n  from ${pin}\n  to   ${RINGO}`);
  });
  const a = shared(yours).replace(/(ringosec\/scan[\w./-]*@)[0-9a-f]{40}\b([ \t]+#.*)?/g, `$1${RINGO}`);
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

  let { file, text, next } = fix ? FIX : SCAN;
  let project = root; // the folder with the package.json and lockfile the weekly run uses
  let note = '';
  if (!fix) ({ text, note } = onBranch(text, defaultBranch(root)));
  // What the weekly run would refuse, said before there is a file to commit.
  if (fix) {
    // The folder named, from the top. One with no package.json or lockfile of its own is not a project.
    const named = git(dir, ['rev-parse', '--show-prefix']).stdout.replace(/\/?\n$/, '');
    const folder = PROJECT.some((f) => existsSync(join(root, named, f))) ? named : '';
    try {
      project = lockDir(root, folder || '.');
      readLockfile(project);
    } catch (e) {
      const step = e.message.startsWith('lockfileVersion') ? ` To go on, ${RELOCK}, then \`ringosec init --fix\` again.` : '';
      return { out: `${e.message.replace(/\s+/g, ' ')}. No file was written.${step}${folder ? '' : elsewhere(root, dir)}`, code: 2 };
    }
    const path = relative(realpathSync(root), realpathSync(project)).split(sep).join('/');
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
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, text, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return existing(file, readFileSync(path, 'utf8'), text);
  }
  // The repository's workflows are about the folder at its top.
  const warn = note + (fix ? needsLogin(project) + engineRules(project, root) + noTest(project) + (project === root || realpathSync(project) === realpathSync(root) ? ciHints(root) : '') : '');
  return { out: `Wrote ${file}:\n\n${text}\n${warn}${next}`, code: 0 };
}
