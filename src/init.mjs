// `ringosec init [--fix]`: write the workflow that runs the scan, or the weekly fix. No commit, no push, no overwrite, no network.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { LOCKS, readLockfile } from './advisories.mjs';
import { lockDir } from './fix/plan.mjs';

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

const RECIPE = `This repository's origin is not on GitHub, so no file was written. Run these in your CI instead:

  npm install -g github:ringosec/scan
  ringosec scan || [ $? -eq 1 ]   # findings do not fail the job; a check that could not run does`;

const NO_TEST = 'This repository has no test script, so no pull request can be opened yet. Set test-command under `with:` in the file.';

// The same rules as try/try.sh. Only these fixed names are ever printed: package.json is untrusted text.
function noTest(root) {
  let scripts;
  try {
    scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
    if (scripts?.test && !scripts.test.includes('no test specified')) return '';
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

const git = (cwd, args, input) => spawnSync('git', args, { cwd, input, encoding: 'utf8' });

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

/** Returns what to print and the exit status. */
export function init(dir, { fix = false } = {}) {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new Error(`${dir} is not in a git repository; run \`ringosec init\` inside one`);
  const root = top.stdout.replace(/\n$/, '');
  const remote = git(root, ['remote', 'get-url', 'origin']);
  // An SSH host alias hides github.com, so a .github folder counts too.
  if (remote.status === 0 && !/(^|[@/.])github\.com[:/]/.test(remote.stdout) && !existsSync(join(root, '.github'))) {
    if (fix) return { out: "The weekly fix runs on github.com only, and this repository's origin is elsewhere. No file was written.", code: 2 };
    return { out: RECIPE, code: 0 };
  }

  let { file, text, next } = fix ? FIX : SCAN;
  let project = root; // the folder with the package.json and lockfile the weekly run uses
  // What the weekly run would refuse, said before there is a file to commit.
  if (fix) {
    // The folder named, from the top. One with no package.json or lockfile of its own is not a project.
    const named = git(dir, ['rev-parse', '--show-prefix']).stdout.replace(/\/?\n$/, '');
    const folder = PROJECT.some((f) => existsSync(join(root, named, f))) ? named : '';
    try {
      project = lockDir(root, folder || '.');
      readLockfile(project);
    } catch (e) {
      return { out: `${e.message.replace(/\s+/g, ' ')}. No file was written.${folder ? '' : elsewhere(root, dir)}`, code: 2 };
    }
    const path = relative(realpathSync(root), realpathSync(project)).split(sep).join('/');
    if (path) {
      const why = refused(path);
      if (why) return { out: `The weekly fix cannot use the folder ${JSON.stringify(path)}: ${why}. Rename it. No file was written.`, code: 2 };
      // Single-quoted YAML has one escape: a doubled quote. A function, so `$` in the name stays as it is.
      text = text.replace('    with:\n', (line) => `${line}      path: '${path.replaceAll("'", "''")}'\n`);
    }
  }

  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, text, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (readFileSync(path, 'utf8') === text) return { out: `${file} is already set up. Nothing was changed.`, code: 0 };
    const diff = git(root, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', file, '-'], text).stdout;
    return { out: `${file} already exists, so nothing was written. Yours (-) against what init writes (+):\n\n${diff}`, code: 2 };
  }
  const warn = fix ? noTest(project) : '';
  return { out: `Wrote ${file}:\n\n${text}\n${warn}${next}`, code: 0 };
}
