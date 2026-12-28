# Weekly fix

## Weekly fix PR

One pull request with dependency upgrades that have advisories, opened only if your tests pass with
them. **It has opened real PRs, and they were merged. So far only on our own repos.**
`ringosec init --fix` writes this file, `.github/workflows/ringosec-fix.yml`. You can also add it by hand:

```yaml
# Written by `ringosec init --fix`. Every Monday: upgrade dependencies that have advisories, run your
# tests, and open one pull request if they pass. With dry-run: true it opens nothing and prints the
# pull request in the run's log. Package names and versions go to api.osv.dev and the npm registry.
# Tests need a secret or a database? Add `test-command:` under `with:` with a command that passes without.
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
      actions: read # finds what failed last week, so it is not tried again
    uses: ringosec/scan/.github/workflows/fix.yml@5b40b5de7db7d4a64437c12a99470bd6e461a5fa
    with:
      dry-run: true
```

It starts as a dry run: it prints the pull request and opens nothing. To have it opened, change
`dry-run` to `false` in the file.

- You grant `contents: write`, `pull-requests: write` and `actions: read`. The job that opens the PR uses the
  first two. The job that reads earlier results is given all three. Neither runs your code or your packages'.
- An upgrade whose tests failed is not tried again until the package or your code changes. Critical ones and
  malware always are, and so is everything when you start the workflow by hand. The commit pinned
  above does not do that yet: [get a newer version](#get-a-newer-version) once it is out. In a private
  repository, every upgrade is tried each week if you do not grant `actions: read`.
- Turn on "Allow GitHub Actions to create and approve pull requests" (Settings > Actions > General >
  Workflow permissions). Without it the PR cannot be opened. If a run already failed on it, turn it on, open
  that run and choose **Re-run failed jobs** within 7 days: your tests do not run again.
- If your organization limits which actions may run, an organization owner has to allow
  `ringosec/*, actions/*` first (organization Settings > Actions > General > Policies).
- If your CI runs on pull requests, it waits on this PR until someone clicks **Approve workflows to run**.
- If the PR gets a merge conflict, run the workflow again from the Actions tab: it updates the PR.
- In a public repository, GitHub turns off scheduled workflows after 60 days without repository
  activity. Turn it on again in the Actions tab (ringosec fix > Enable workflow):
  [GitHub's page](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows).
- github.com only: GitHub Enterprise Server is not supported.
- The test job gets no secrets, so private packages are not reachable: if the install needs a token, no
  PR is opened.
- `package-lock.json` must match `package.json`. If it does not, no PR is opened, and the run says which packages differ.
- Registry dependencies and linked folders inside the project only. With any other git or file dependency no PR can be opened, and `ringosec init --fix` writes no file.
- npm with a `package-lock.json` v2 or v3 and no second lockfile unless `packageManager` names npm, or
  pnpm 10.16 or later with the exact version in `packageManager` and no `pnpm-workspace.yaml` or
  `.pnpmfile.cjs`. Yarn is not supported.
- Install scripts run in the test job as your own settings allow: `npm ci` runs them, and pnpm runs
  only those you approved.
- No major upgrades unless you
  [turn them on](#major-upgrades), only versions at least 7 days old, or older when `min-release-age` in your `.npmrc` asks for more days. Every upgrade is marked unsure: nothing says your code reaches the advisory.
- An upgrade that brings in a package with an advisory you did not have before is left out. The commit
  pinned above does not do that yet: check the packages the PR adds.
- Each run that tests upgrades saves what it tried, and which upgrades passed or failed, as a small JSON file
  on its run page (Artifacts > `results-ringosec-plan`) for up to 90 days. It stays in your repository: nothing
  is sent to us. The commit pinned above does not do that yet.
- Other inputs: `path` (default `.`) and `test-command` (default `npm test`, run after `npm ci` or
  `pnpm install --frozen-lockfile`).
- Every line of `test-command` must pass, and every part of a pipe, as in a workflow `run:` step. The
  commit pinned above does not do that yet: until the pin moves, join the commands with `&&` and use no pipe.
- Your tests run on the Node version in `.nvmrc`, else `.node-version`, else `volta.node` in
  `package.json`, else `.tool-versions`, `mise.toml` or `engines.node` when it allows one major.
  Without one, they run on the newest LTS. The commit pinned above does not do that yet: it reads only
  `.nvmrc`, so add one.
- The first scheduled run of a month adds last month's report to its summary (Actions > ringosec fix >
  the run): each weekly fix PR opened, merged or closed that month, or still open, and what became of it. The commit pinned above does not do that yet.
- Each `path` value gets its own queue, and each lockfile its own branch and PR, so a repo with several
  projects can call this once per project folder that has a lockfile. The commit pinned above does not do
  that yet: until the pin moves, use one job per repo.
- Use one job per lockfile. A member of an npm workspace shares the root's lockfile, and the plan covers
  all of it, so `npm ci` and `test-command` run in the root, not in `path`. Jobs for two members would
  share one branch. The commit pinned above does not do that yet: it tests in `path`.
- `urgent: true` takes only malware and critical advisories, and adds them to the open PR without
  removing what it has. For a daily run, add `{ cron: '43 5 * * *' }` to `schedule` and
  `urgent: ${{ github.event.schedule == '43 5 * * *' }}` under `with`. Versions under 7 days old
  still wait, also for malware.
- To put a package off, add it to `.github/ringosec-not-now.json`:
  `[{ "package": "lodash", "reason": "we remove it in January", "until": "2027-01-31" }]`. Until that
  date the PR and the job summary list it with your reason; from that date it is proposed again. At
  most 180 days, and malware is never put off. A mistake in the file stops the run and names the line.
- The commit pinned above has no pnpm, `urgent` or not-now support yet.
- Your tests run next to the new packages' code: a hostile package can fake a pass, and can read and
  send out your source during that job.
- Package names and versions go to `api.osv.dev` and the npm registry.

### Next to Dependabot or Renovate

You can keep them. The weekly fix only upgrades packages with a known advisory, all in one pull request. The other
tool does not know about it, so for a while you may see two pull requests for the same package.

- Merge either one. The next weekly run reads your default branch, so what is already fixed there is left out.
- When that leaves nothing to fix, the run's summary says our open pull request is no longer needed. You close it.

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
- The other setup steps and inputs are at the top of [the template](../templates/gitlab-fix.yml).
- The limits above on npm, upgrades and hostile packages apply here too. Package names and versions go to
  `api.osv.dev` and the npm registry, and the jobs fetch this repo from GitHub.

### Major upgrades

Off by default, and only on GitHub. To try them, add a second job to the weekly fix file: a copy of the
first with another name and `major: true` under `with:`. Each week it tries one major upgrade (or 0.x minor one, or any 0.0.x one) of a package in your
package.json that has an advisory, and opens it as a pull request of its own if your tests pass. Read the
package's changelog before you merge: tests do not cover everything. The commit pinned above does not have
this yet.

### Get a newer version

Your file runs one exact commit of ours, so nothing changes until you change it. Ringo does not tell you
when there is a newer version. To check, install the command again and run it in your repository:

```sh
npm install -g --allow-git=all github:ringosec/scan
ringosec init --fix
```

If your file has another commit, it prints the line to change and writes nothing:

```text
.github/workflows/ringosec-fix.yml:16 uses another Ringo commit. To get this version, change it there:
  from <the commit you have>
  to   <the new commit>

Nothing was written.
```

- Change that line and commit it. If it also lists other differences, copy the `+` lines you want.
- Renovate [skips a commit with no version comment](https://docs.renovatebot.com/modules/manager/github-actions/)
  by default, and this line has none.
- On GitLab, change the commit in both places: the `remote` URL and `ref`.

### Turn it off

- Delete `.github/workflows/ringosec-fix.yml` and commit. To pause instead: Actions > ringosec fix > `…` > Disable workflow.
- Close the open PRs and delete their branches, `ringosec/fix` and, for major upgrades, `ringosec/major`
  (a subfolder's may end in `-dir-…`).
- If nothing else needs it, turn "Allow GitHub Actions to create and approve pull requests" back off.
- A closed, unmerged PR's versions are not offered again. To get one again, edit that PR's description
  and delete the package from its last line.
- GitLab: delete the `include` and the `ringosec-fix` schedule (deactivate it to pause), revoke the token, delete
  `RINGOSEC_TOKEN`, then close the merge request and delete `ringosec/fix`. Closed versions work the same way.
- The weekly fix sends us nothing, so there is nothing to delete on our side.
