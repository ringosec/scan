# Ringo Security scan

Finds security bugs in your JavaScript and TypeScript (injection, eval, unsafe MCP tool handlers)
and shows them as annotations on the pull request. It runs on your runner and your code never leaves it.
When scanning a public repo the Action makes no network request. On a private repo it makes one,
to `https://ringosec.com/api/entitlement`, sending the repo owner's name (org or user) to check the
Team plan. If that request fails, the scan runs anyway.

```yaml
- uses: actions/checkout@v4
- uses: ringosec/scan@v1
```

## Inputs

| Input | Default | |
|---|---|---|
| `path` | `.` | Folder to scan |
| `fail-on` | `none` | `finding` fails the step when there are findings |

## Code scanning (optional)

```yaml
- uses: ringosec/scan@v1
  id: scan
- uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: ${{ steps.scan.outputs.sarif }}
```

That step needs `security-events: write`.

## Weekly fix PR

One pull request with dependency upgrades that have advisories, opened only if your tests pass with
them. **It has not been run on a live repo yet.** Add this file as `.github/workflows/ringosec-fix.yml`:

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
    uses: ringosec/scan/.github/workflows/fix.yml@<full commit sha>
    with:
      dry-run: ${{ inputs.dry-run == true }}
```

- You grant `contents: write` and `pull-requests: write`. Only the job that opens the PR gets both, and
  it runs none of your code or your packages'.
- Turn on "Allow GitHub Actions to create and approve pull requests" (Settings > Actions > General >
  Workflow permissions). Without it the PR cannot be opened.
- CI on the PR waits until someone clicks **Approve workflows to run**.
- github.com only: GitHub Enterprise Server is not supported.
- npm with a `package-lock.json` v2 or v3. At most 5 packages, no major upgrades, only versions at
  least 7 days old. Every upgrade is marked unsure: nothing says your code reaches the advisory.
- Other inputs: `path` (default `.`) and `test-command` (default `npm test`, run after `npm ci`).
- Calls with different `path` values share one queue where only one waits, and share one branch and
  PR. Use one per repo for now.
- Your tests run next to the new packages' code: a hostile package can fake a pass, and can read and
  send out your source during that job.
- Package names and versions go to `api.osv.dev` and the npm registry. On a private repo the owner name
  also goes to `ringosec.com`: the Team plan is not on sale, so a private repo gets no PR, unless that
  request fails.

## Command line

The same code rules, plus known advisories for the packages in your lockfile, from a checkout of this
repo (Node 20.19 or later):

```sh
npm ci
node src/cli.mjs scan /path/to/your/repo          # add --json for machines
```

Or install the `ringosec` command: `npm install -g github:ringosec/scan`, then `ringosec scan [path]`.

**What leaves your machine:** your source code never does. The package names and versions in your
`package-lock.json`, private ones included, are sent to [OSV](https://osv.dev) at `api.osv.dev`.
No signup, no telemetry.

The `--json` output starts with `schemaVersion` and is described by [schema/scan-v1.json](schema/scan-v1.json)
(JSON Schema draft-07). New fields may be added within a version; removing a field or changing its type
needs a new version, so ignore fields you do not know.

It needs a git repository (it scans tracked files) and a `package-lock.json` with lockfileVersion 2
or 3; other lockfiles are not read yet. Workspace links and git or file dependencies are skipped and
counted. It never runs your code or install scripts.

Exit status: `0` clean, `1` findings or advisories, `2` a check did not run or did not finish (for
example, OSV could not be reached).

## Price

Free for public repos. The Team plan for private repos, $15 per private repo per month plus tax, is
not on sale yet: there is nothing to buy today. On a private repo without it the scan still runs and
adds one warning. Details: [ringosec.com](https://ringosec.com/#pricing).

Licensed [FSL-1.1-ALv2](LICENSE.md).
