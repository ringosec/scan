# Commands and inputs

## Inputs

| Input | Default | |
|---|---|---|
| `path` | `.` | Folder to scan |
| `fail-on` | `none` | `finding` fails the step when there are findings |
| `changed-only` | `false` | `true` scans only the files a pull request changes. Any other run scans everything |

`changed-only` makes the scan of a pull request faster, and `fail-on: finding` then fails only for the files
it changes. Set `fetch-depth: 2` on `actions/checkout`, so git can tell which files those are. When it cannot, all
files are scanned and the log says why. Also run the scan on pushes to your main branch: a changed file can turn
a line in another file into a finding.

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
        continue-on-error: true
        if: ${{ !cancelled() && steps.scan.outputs.sarif }}
        with:
          sarif_file: ${{ steps.scan.outputs.sarif }}
```

The `if:` line uploads the findings also when `fail-on: finding` fails the scan. The upload fails in a
repository without code scanning and in a pull request from a fork; with `continue-on-error` that does not fail
the job.

## New packages in a pull request (optional)

This writes the packages a pull request adds to the job summary: name, age and known advisories. It also
lists, as a changed version, a package the pull request moves to a version with a known advisory. It
does not comment, and what it finds does not fail the job; a check that could not run does, and what it did
find is still in the log and the summary. It reads one folder's lockfile and names, in the job log, another
folder whose lockfile the pull request changes. The commit pinned below does not do three of these yet: list
changed versions, name another folder, and list the packages when a package's age could not be read. Add it as
`.github/workflows/new-packages.yml`:

```yaml
name: new packages
on:
  pull_request:
  merge_group:
permissions: { contents: read }
jobs:
  new:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with: { node-version: 24 }
      - run: npm install -g --allow-git=all "github:ringosec/scan#bd01f682c1a7b5d43382ce79035b40479d02bfc4"
      - run: |
          code=0
          ringosec new --base "origin/$GITHUB_BASE_REF" > "$RUNNER_TEMP/new.txt" || code=$?
          cat "$RUNNER_TEMP/new.txt"
          if [ -s "$RUNNER_TEMP/new.txt" ]; then
            { echo '```'; cat "$RUNNER_TEMP/new.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
          fi
          if [ "$code" -gt 1 ]; then exit 1; fi
```

In a merge queue the job is skipped, which GitHub counts as passed: the packages were checked on the pull
request. So you can make this check required.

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

SQL built from outside input is found in files that import the drivers and query builders for Postgres, MySQL and SQLite,
or Sequelize, TypeORM, Knex, Drizzle or Prisma. A file that imports `mssql`, `oracledb`, `kysely` or
`@planetscale/database` is not checked for it yet.

Or install the `ringosec` command: `npm install -g --allow-git=all github:ringosec/scan`, then `ringosec scan [path]`.

`ringosec new --base origin/main` lists the packages a branch adds to the lockfile, how old each version is, and any known advisory. Without `--base` it compares with the default branch of `origin` and says which one that is; where git does not know it, as in many CI checkouts, it asks for `--base`. It also lists, as a changed version, a package the branch moves to a version with a known advisory; a move to a version without one is not listed. A package from git, or from a file that `package.json` or the package that needs it asks for as a URL on a host other than a registry, is listed when the branch adds it or changes its address, as `from git` or `from <host>`, with `age not known`; one from git is not checked for advisories. It exits 1 when anything listed has an advisory, and prints nothing when there is nothing to list. The names and versions of added packages and changed versions go to OSV, those of files from a URL included, packages from git left out. The names of the listed packages, except those from git or from a URL, go to registry.npmjs.org.

`ringosec done` answers one question for a coding agent, or for you: is this security fix finished? It compares the files you changed with the commit your branch started from, also before you commit, and then runs `npm test`. The first line is the answer:

- `Done` (exit code 0): a finding is gone, nothing is new and the tests pass.
- `Not done` (1): what is still wrong, and the next step. Failing tests always give this answer, also when they failed before your change; if they did, ask a person. It is also the answer when the lockfile moved a package and `node_modules` still has the old version, or does not have it: the tests would run on something else. The next step then names the install command.
- `Needs a person` (3): the finding is gone, but in a way someone should look at, such as a comment that turns the rule off, a test that was removed, skipped or changed, a changed snapshot or test runner setting, no test script to run, or a changed workspace whose own tests `npm test` does not run; that answer names the `--test` command that runs them. Adding tests is fine. Inside a folder of the repo it is also the answer when a file outside that folder changed: run it at the top of the repo.
- `Not checked` (2): a check could not run, so there is no answer.

`--base <ref>` names the branch to compare with, `--test "<command>"` runs another test command and `--json` prints the answer as JSON. It scans only the files you changed. `npm test` runs the code of the project, as when you start it yourself.

`ringosec were-we-hit` answers "did we ever install a malicious version?". It searches every version of `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` and `yarn.lock` in the git history of every branch on this machine, fetched ones such as `origin/side` included, for known malware, also when it was removed since, and names the commits where it came in and went out. The package names and versions go to OSV; nothing else leaves your machine. With `--package name@version` it searches for that exact version only and sends nothing; repeat `--package` for more. It exits 1 when it finds something and 2 when the search is not complete: a shallow clone, or a lockfile it could not read, such as one npm 6 or Bun wrote. An install that bypassed the lockfile leaves no trace in git, so it is not found.

`ringosec were-we-hit --org <name>` does the same for every repo of a GitHub organization, archived ones included and forks left out, on all their branches. It needs the [GitHub CLI](https://cli.github.com), logged in, and searches the repos that login can see. It clones one repo at a time to a temporary folder, without its files, and removes it before the next; nothing on GitHub changes. It names every repo it could not search and then exits 2.

**What leaves your machine:** your source code never does. The package names and versions in your
`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` or `yarn.lock`, private ones included, are sent to [OSV](https://osv.dev) at `api.osv.dev`.
No signup, no telemetry.

**Behind a company proxy:** set `NODE_USE_ENV_PROXY=1` next to `HTTPS_PROXY`. Without it, Node ignores
`HTTPS_PROXY` and the checks cannot reach OSV or the npm registry. It needs Node 22.21 or 24 on.

`--sarif <file>` also writes the code findings and the advisories as one SARIF file, which
`github/codeql-action/upload-sarif` puts in GitHub's Security tab. The file is not written when a check
did not run or did not finish.

The `--json` output starts with `schemaVersion` and is described by [schema/scan-v1.json](../schema/scan-v1.json)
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

With no lockfile at the top, the job scans each folder that has one. If the file is already there, it prints what to add. `ringosec init --fix` writes the GitHub workflow only. For GitLab, set it up by hand: see [GitLab](weekly-fix.md#gitlab).

`ringosec init --fix` writes the [weekly fix](weekly-fix.md#weekly-fix-pr) workflow instead, with `dry-run: true`.
If `package.json` and the lockfile are in a folder, name it (`ringosec init --fix web`) or run the
command inside it: the workflow still goes to `.github/workflows` at the top, with `path: 'web'`.
With several projects, run it once for each (`ringosec init --fix api`, then `ringosec init --fix web`). The
one file gets a job per folder, each with `dry-run: true`; the lines already there are not changed. If a job
cannot be added safely, nothing is written and the job to paste is printed.

A file without an extension is scanned when it sits in a `bin` folder or git marks it executable, and its first line
is a `#!` naming `node`, `bun`, `deno` or `tsx`.

It needs a git repository (it scans tracked files) and a `package-lock.json` or `npm-shrinkwrap.json` with lockfileVersion 2
or 3 (npm uses the shrinkwrap when both are there, and so does the scan), a `pnpm-lock.yaml` with lockfileVersion 9.0 (pnpm 9 and later), or a `yarn.lock`; other lockfiles are not read
yet. When a folder has more than one, the scan reads the one that `packageManager` in `package.json` names, or all of them if it
names none, and says which. One scan checks the lockfile of the folder you name. If other folders have their own, it lists them with the command
for each. Workspace links and git or file dependencies are skipped and
counted. It never runs your code or install scripts.

Some code is left out: `node_modules`, `dist`, `.next`, fixtures, `*corpus` folders, `benchmarks/suites`, Yarn's
own files (`.yarn/releases`, `.yarn/plugins`, `.yarn/sdks`, `.pnp.cjs`, `.pnp.loader.mjs`), `.d.ts` and minified
(`.min.js`, `.min.cjs`, `.min.mjs`) files, and `build`, `coverage` and `out` when they sit next to a `package.json` (elsewhere they are
scanned). Copied code (`vendor`, `vendored`) is left out at the root of the repository or next to a `package.json`; elsewhere,
such as `src/vendor/`, it is scanned as your own. `test-files` folders are left out too. Findings in test files (`*.test.*`, `*.spec.*`,
`__tests__`) are not reported, hardcoded keys included. The scan says how many files it skipped and in which folders. `.vue`, `.svelte` and `.astro` files are
counted but not read, and the scan says how many there are. Findings that an inline ESLint
comment turns off are counted and not listed: the comment is your choice. Git submodules are not checked, and the
scan names them. While there are any of these, or when
no file was checked, the scan never prints "clean". The exit status does not change.

Exit status: `0` clean, `1` findings or advisories, `2` a check did not run or did not finish (for
example, OSV could not be reached).
