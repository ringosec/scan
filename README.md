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

## Price

Free for public repos. The Team plan for private repos, $15 per private repo per month plus tax, is
not on sale yet: there is nothing to buy today. On a private repo without it the scan still runs and
adds one warning. Details: [ringosec.com](https://ringosec.com/#pricing).

Licensed [FSL-1.1-ALv2](LICENSE.md).
