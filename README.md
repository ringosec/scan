# Ringo Security scan

Once a week, it opens one pull request that upgrades npm dependencies with advisories, only if your
tests pass with them. It has opened one real PR on our own repo.

In your repository (npm and github.com only, Node 20.19 or later):

```sh
npm install -g github:ringosec/scan
ringosec init --fix
```

`init --fix` writes the workflow file and names the one setting to change. Commit the file to your default
branch. It starts as a dry run: go to Actions > ringosec fix > Run workflow, then open that run. Its
summary shows the pull request it would open, or why there is none.

It also scans your JavaScript and TypeScript for security bugs and marks them on the pull request. The
scan runs on your runner and makes no network request. It does not check your dependencies for known
advisories; the weekly fix and `ringosec scan` do. To add it:

```yaml
- uses: actions/checkout@v5
- uses: ringosec/scan@v1
```

## Inputs

| Input | Default | |
|---|---|---|
| `path` | `.` | Folder to scan |
| `fail-on` | `none` | `finding` fails the step when there are findings |

## Code scanning (optional)

```yaml
jobs:
  scan:
    runs-on: ubuntu-latest
    permissions:
      actions: read # for private repositories
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v5
      - uses: ringosec/scan@v1
        id: scan
      - uses: github/codeql-action/upload-sarif@v4
        if: ${{ !cancelled() && steps.scan.outputs.sarif }}
        with:
          sarif_file: ${{ steps.scan.outputs.sarif }}
```

The `if:` line uploads the findings also when `fail-on: finding` fails the scan.

## Weekly fix PR

One pull request with dependency upgrades that have advisories, opened only if your tests pass with
them. **It has opened a real PR on one of our own repos.** Add this file as `.github/workflows/ringosec-fix.yml`:

```yaml
name: ringosec fix
on:
  schedule: [{ cron: '17 6 * * 1' }]
  workflow_dispatch:
    inputs:
      dry-run: { type: boolean, default: false }
permissions: { contents: read }
jobs:
  fix:
    permissions: { contents: write, pull-requests: write }
    uses: ringosec/scan/.github/workflows/fix.yml@5b40b5de7db7d4a64437c12a99470bd6e461a5fa
    with:
      dry-run: ${{ inputs.dry-run == true }}
```

- You grant `contents: write` and `pull-requests: write`. Only the job that opens the PR gets both, and
  it runs none of your code or your packages'.
- Turn on "Allow GitHub Actions to create and approve pull requests" (Settings > Actions > General >
  Workflow permissions). Without it the PR cannot be opened.
- CI on the PR waits until someone clicks **Approve workflows to run**.
- In a public repository, GitHub turns off scheduled workflows after 60 days without repository
  activity. Turn it on again in the Actions tab (ringosec fix > Enable workflow):
  [GitHub's page](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows).
- github.com only: GitHub Enterprise Server is not supported.
- The test job gets no secrets, so private packages are not reachable: if the install needs a token, no
  PR is opened.
- Registry dependencies and linked folders inside the project only. With any other git or file dependency no PR can be opened, and `ringosec init --fix` writes no file.
- npm with a `package-lock.json` v2 or v3, or pnpm 10.16 or later with the exact version in
  `packageManager` and no `pnpm-workspace.yaml` or `.pnpmfile.cjs`. Yarn is not supported.
- Install scripts run in the test job as your own settings allow: `npm ci` runs them, and pnpm runs
  only those you approved.
- At most 5 packages, no major upgrades, only versions at
  least 7 days old. Every upgrade is marked unsure: nothing says your code reaches the advisory.
- An upgrade that brings in a package with an advisory you did not have before is left out.
- Other inputs: `path` (default `.`) and `test-command` (default `npm test`, run after `npm ci` or
  `pnpm install --frozen-lockfile`).
- Every line of `test-command` must pass, and every part of a pipe, as in a workflow `run:` step.
- Your tests run on the Node version in `.nvmrc`, else `.node-version`, else `volta.node` in
  `package.json`, else `.tool-versions`, `mise.toml` or `engines.node` when it allows one major.
  Without one, they run on the newest LTS.
- Each `path` value gets its own queue, branch and PR, so a repo with several projects can call this
  once per project folder.
- `urgent: true` takes only malware and critical advisories, and adds them to the open PR without
  removing what it has. For a daily run, add `{ cron: '43 5 * * *' }` to `schedule` and
  `urgent: ${{ github.event.schedule == '43 5 * * *' }}` under `with`. Versions under 7 days old
  still wait, also for malware.
- To put a package off, add it to `.github/ringosec-not-now.json`:
  `[{ "package": "lodash", "reason": "we remove it in January", "until": "2027-01-31" }]`. Until that
  date the PR and the job summary list it with your reason; from that date it is proposed again. At
  most 180 days, and malware is never put off. A mistake in the file stops the run and names the line.
- Your tests run next to the new packages' code: a hostile package can fake a pass, and can read and
  send out your source during that job.
- Package names and versions go to `api.osv.dev` and the npm registry.

### GitLab

The same weekly fix as a merge request. **Not yet run on a real GitLab project**: start with the dry run,
which prints the merge request and writes nothing. Add this to `.gitlab-ci.yml`, with the full commit sha
of this repo you want to run in both places:

```yaml
include:
  - remote: https://raw.githubusercontent.com/ringosec/scan/<sha>/templates/gitlab-fix.yml
    inputs:
      ref: <sha>
      dry-run: true
```

- Create an access token with the `api` and `write_repository` scopes and the Developer role. Add it as the
  CI/CD variable `RINGOSEC_TOKEN`: Protected, Masked, environment scope `ringosec-open`. The scope is what
  keeps it from the job that runs your tests; that job stops if it can see the token.
- Add a weekly pipeline schedule on the default branch with the description `ringosec-fix`.
- The other setup steps and inputs are at the top of [the template](templates/gitlab-fix.yml).
- The limits above on npm, upgrades and hostile packages apply here too. Package names and versions go to
  `api.osv.dev` and the npm registry, and the jobs fetch this repo from GitHub.

### Turn it off

- Delete `.github/workflows/ringosec-fix.yml` and commit. To pause instead: Actions > ringosec fix > `…` > Disable workflow.
- Close the open PR and delete its branch, `ringosec/fix` (a subfolder's may end in `-dir-…`).
- If nothing else needs it, turn "Allow GitHub Actions to create and approve pull requests" back off.
- A closed, unmerged PR's versions are not offered again. To get one again, edit that PR's description
  and delete the package from its last line.
- GitLab: delete the `include` and the `ringosec-fix` schedule (deactivate it to pause), revoke the token, delete
  `RINGOSEC_TOKEN`, then close the merge request and delete `ringosec/fix`. Closed versions work the same way.
- The weekly fix sends us nothing, so there is nothing to delete on our side.

## New packages in a pull request (optional)

This writes the packages a pull request adds to the job summary: name, age and known advisories. It also
lists, as a changed version, a package the pull request moves to a version with a known advisory. It
does not comment, and what it finds does not fail the job; a check that could not run does. It reads one
folder's lockfile and names, in the job log, another folder whose lockfile the pull request changes. Add it as
`.github/workflows/new-packages.yml`:

```yaml
name: new packages
on: pull_request
permissions: { contents: read }
jobs:
  new:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with: { node-version: 24 }
      - run: npm install -g "github:ringosec/scan#bd01f682c1a7b5d43382ce79035b40479d02bfc4"
      - run: |
          code=0
          ringosec new --base "origin/$GITHUB_BASE_REF" > "$RUNNER_TEMP/new.txt" || code=$?
          if [ "$code" -gt 1 ]; then exit 1; fi
          if [ -s "$RUNNER_TEMP/new.txt" ]; then
            { echo '```'; cat "$RUNNER_TEMP/new.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
          fi
```

The names and versions of added packages and changed versions go to `api.osv.dev`. The names of the packages
it lists go to registry.npmjs.org.

## Command line

The same code rules, plus known advisories for the packages in your lockfile, from a checkout of this
repo (Node 20.19 or later):

```sh
npm ci
node src/cli.mjs scan /path/to/your/repo          # add --json for machines
```

Two rules, slow regular expressions and check-then-use on files, leave out scripts you run by hand: a file that
starts with `#!` or exports nothing, and takes no requests. The scan reads the file's text to decide, so it can miss one
that passes outside input along.

Or install the `ringosec` command: `npm install -g github:ringosec/scan`, then `ringosec scan [path]`.

`ringosec new --base origin/main` lists the packages a branch adds to the lockfile, how old each version is, and any known advisory. It also lists, as a changed version, a package the branch moves to a version with a known advisory; a move to a version without one is not listed. It exits 1 when anything listed has an advisory, and prints nothing when there is nothing to list. The names and versions of added packages and changed versions go to OSV. The names of the listed packages go to registry.npmjs.org.

**What leaves your machine:** your source code never does. The package names and versions in your
`package-lock.json`, `pnpm-lock.yaml` or `yarn.lock`, private ones included, are sent to [OSV](https://osv.dev) at `api.osv.dev`.
No signup, no telemetry.

`--sarif <file>` also writes the code findings and the advisories as one SARIF file, which
`github/codeql-action/upload-sarif` puts in GitHub's Security tab. The file is not written when a check
did not run or did not finish.

The `--json` output starts with `schemaVersion` and is described by [schema/scan-v1.json](schema/scan-v1.json)
(JSON Schema draft-07). New fields may be added within a version; removing a field or changing its type
needs a new version, so ignore fields you do not know.

`ringosec init [path]` writes `.github/workflows/ringosec.yml`, which scans the code on every pull
request, pinned to a full commit SHA. It commits nothing and never overwrites a file.

Not on GitHub Actions? The same command sets up the scan of your code and lockfile there:

| Your CI | What `ringosec init` does |
|---|---|
| GitLab CI | writes `.gitlab-ci.yml` |
| Bitbucket Pipelines | writes `bitbucket-pipelines.yml` |
| Azure Pipelines | writes `azure-pipelines.yml` |
| Jenkins | prints a stage for your `Jenkinsfile` |
| Another one | prints the command to run |

If the file is already there, it prints what to add. `ringosec init --fix` writes the GitHub workflow only. For GitLab, set it up by hand: see [GitLab](#gitlab).

`ringosec init --fix` writes the [weekly fix](#weekly-fix-pr) workflow instead, with `dry-run: true`.
If `package.json` and the lockfile are in a folder, name it (`ringosec init --fix web`) or run the
command inside it: the workflow still goes to `.github/workflows` at the top, with `path: 'web'`.

`ringosec fix [path]` writes the same upgrades to `package.json` and `package-lock.json` on your machine,
with no workflow. It installs nothing and runs no tests, so run `npm ci` and your tests after it. It stops
if either file has uncommitted changes.

It needs a git repository (it scans tracked files) and a `package-lock.json` with lockfileVersion 2
or 3, a `pnpm-lock.yaml` with lockfileVersion 9.0 (pnpm 9 and later), or a `yarn.lock`; other lockfiles are not read
yet. When a folder has more than one, the scan reads the one that `packageManager` in `package.json` names, or all of them if it
names none, and says which. One scan checks the lockfile of the folder you name. If other folders have their own, it lists them with the command
for each. Workspace links and git or file dependencies are skipped and
counted. It never runs your code or install scripts.

Some code is left out: `node_modules`, `dist`, `.next`, fixtures, `*corpus` folders, `benchmarks/suites`, `.d.ts`
and `.min.js` files, and `build`, `coverage` and `out` when they sit next to a `package.json` (elsewhere they are
scanned). The scan says how many files it skipped and in which folders. `.vue`, `.svelte` and `.astro` files are
counted but not read, and the scan says how many there are. Findings that an inline ESLint
comment turns off are counted and not listed: the comment is your choice. While there are any of either, or when
no file was checked, the scan never prints "clean". The exit status does not change.

Exit status: `0` clean, `1` findings or advisories, `2` a check did not run or did not finish (for
example, OSV could not be reached).

## Claude Code plugin

Checks npm packages before a coding agent installs them, and blocks known malware. Free, no telemetry.
How to install it and what it checks: [plugin/README.md](plugin/README.md).

## Price

Free for public and private repos. Nothing is on sale.

Licensed [FSL-1.1-ALv2](LICENSE.md).
