// `ringosec init [--fix]`: write the workflow that runs the scan, or the weekly fix. No commit, no push, no overwrite, no network.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readLockfile } from './advisories.mjs';
import { lockDir } from './fix/plan.mjs';

// Third parties and our Action are pinned by full commit SHA. Bump by hand, with the version comment.
// ponytail: RINGO is the tip of feat/next-release until a tag holds it. Re-pin to that tag before this ships.
const RINGO = '8de09077571779bfba46dbd0ea8125c75cc27ea9';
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
Run workflow) and read the pull request it would open. Change dry-run to false to have it opened.`,
};

const RECIPE = `This repository's origin is not on GitHub, so no file was written. Run these in your CI instead:

  npm install -g github:ringosec/scan
  ringosec scan || [ $? -eq 1 ]   # findings do not fail the job; a check that could not run does`;

const NO_TEST = 'This repository has no test script, so no pull request can be opened yet. Set test-command under `with:` in the file.';

// The same rule as try/try.sh.
function hasTest(root) {
  try {
    const t = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts?.test;
    return Boolean(t) && !t.includes('no test specified');
  } catch {
    return false;
  }
}

const git = (cwd, args, input) => spawnSync('git', args, { cwd, input, encoding: 'utf8' });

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

  // What the weekly run would refuse, said before there is a file to commit.
  if (fix) {
    try {
      readLockfile(lockDir(root, '.'));
    } catch (e) {
      return { out: `${e.message.replace(/\s+/g, ' ')}. No file was written.`, code: 2 };
    }
  }

  const { file, text, next } = fix ? FIX : SCAN;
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
  const warn = fix && !hasTest(root) ? `${NO_TEST}\n\n` : '';
  return { out: `Wrote ${file}:\n\n${text}\n${warn}${next}`, code: 0 };
}
