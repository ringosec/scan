# Ringo Security scan

Finds security bugs in your JavaScript and TypeScript (injection, eval, unsafe MCP tool handlers)
and shows them as annotations on the pull request. It runs on your runner and your code never leaves it.
On a public repo the Action makes no network request. On a private repo it makes one,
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
