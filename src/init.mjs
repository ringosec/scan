// `ringosec init`: write the workflow that runs the scan. No commit, no push, no overwrite, no network.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Third parties and our Action are pinned by full commit SHA. Bump by hand, with the version comment.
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
      - uses: ringosec/scan@b11a1c96768976b8916f7c2b9995bd6fdb3bd552 # v1.0.0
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

const RECIPE = `This repository's origin is not on GitHub, so no file was written. Run these in your CI instead:

  npm install -g github:ringosec/scan
  ringosec scan || [ $? -eq 1 ]   # findings do not fail the job; a check that could not run does`;

const git = (cwd, args, input) => spawnSync('git', args, { cwd, input, encoding: 'utf8' });

/** Returns what to print and the exit status. */
export function init(dir) {
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new Error(`${dir} is not in a git repository; run \`ringosec init\` inside one`);
  const root = top.stdout.replace(/\n$/, '');
  const remote = git(root, ['remote', 'get-url', 'origin']);
  // An SSH host alias hides github.com, so a .github folder counts too.
  if (remote.status === 0 && !/(^|[@/.])github\.com[:/]/.test(remote.stdout) && !existsSync(join(root, '.github'))) {
    return { out: RECIPE, code: 0 };
  }

  const { file, text, next } = SCAN;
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
  return { out: `Wrote ${file}:\n\n${text}\n${next}`, code: 0 };
}
