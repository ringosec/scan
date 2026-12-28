# Ringo Security scan

Once a week, it opens one pull request that upgrades npm dependencies with advisories, only if your
tests pass with them. It has opened real PRs, and they were merged. So far only on our own repos.

In your repository (npm and github.com only, Node 20.19 or later):

```sh
npm install -g --allow-git=all github:ringosec/scan
ringosec init --fix
```

npm 12 refuses to install from GitHub by default; `--allow-git=all` allows it for this one command.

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

[`path` and `fail-on`](docs/commands.md#inputs).

## Code scanning (optional)

[Put the findings in GitHub's Security tab](docs/commands.md#code-scanning-optional).

## Weekly fix PR

All its limits, and the workflow file to copy: [docs/weekly-fix.md](docs/weekly-fix.md).

What it needs:

- You grant `contents: write`, `pull-requests: write` and `actions: read`. The job that opens the PR uses the
  first two. The job that reads earlier results is given all three. Neither runs your code or your packages'.
- Turn on "Allow GitHub Actions to create and approve pull requests" (Settings > Actions > General >
  Workflow permissions). Without it the PR cannot be opened.
- If your organization limits which actions may run, an organization owner has to allow
  `ringosec/*, actions/*` first (organization Settings > Actions > General > Policies).
- If your CI runs on pull requests, it waits on this PR until someone clicks **Approve workflows to run**.

What it can't do:

- github.com only: GitHub Enterprise Server is not supported.
- The test job gets no secrets, so private packages are not reachable: if the install needs a token, no
  PR is opened.
- Registry dependencies and linked folders inside the project only. With any other git or file dependency no PR can be opened, and `ringosec init --fix` writes no file.
- npm with a `package-lock.json` v2 or v3 and no second lockfile unless `packageManager` names npm, or
  pnpm 10.16 or later with the exact version in `packageManager` and no `pnpm-workspace.yaml` or
  `.pnpmfile.cjs`. Yarn is not supported.
  The commit pinned above does not have pnpm support yet.
- Install scripts run in the test job as your own settings allow: `npm ci` runs them, and pnpm runs
  only those you approved.
- No major upgrades unless you [turn them on](docs/weekly-fix.md#major-upgrades), only versions at least 7 days old.
  Every upgrade is marked unsure: nothing says your code reaches the advisory.

Warnings:

- Your tests run next to the new packages' code: a hostile package can fake a pass, and can read and
  send out your source during that job.
- Package names and versions go to `api.osv.dev` and the npm registry.

### GitLab

The same weekly fix as a merge request. **Not yet run on a real GitLab project**: start with the dry run,
which prints the merge request and writes nothing.

[Set it up](docs/weekly-fix.md#gitlab).

### Turn it off

Delete `.github/workflows/ringosec-fix.yml` and commit. [All the steps](docs/weekly-fix.md#turn-it-off).

## New packages in a pull request (optional)

[A workflow that lists the packages a pull request adds](docs/commands.md#new-packages-in-a-pull-request-optional).

## Command line

Install the `ringosec` command: `npm install -g --allow-git=all github:ringosec/scan`, then `ringosec scan [path]`.
[Every command and option](docs/commands.md#command-line).

`ringosec were-we-hit` answers "did we ever install a malicious version?" from your git history: [how it works](docs/commands.md#command-line).

**What leaves your machine:** your source code never does. The package names and versions in your
`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml` or `yarn.lock`, private ones included, are sent to [OSV](https://osv.dev) at `api.osv.dev`.
No signup, no telemetry.

## Claude Code plugin

Checks npm packages before a coding agent installs them, and blocks known malware. Free, no telemetry.
How to install it and what it checks: [plugin/README.md](plugin/README.md).

## Price

Free for public and private repos. Nothing is on sale.

Licensed [FSL-1.1-ALv2](LICENSE.md).
