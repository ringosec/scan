# ringosec: check npm packages before a coding agent installs them

A Claude Code hook. When the agent is about to run an install or update command in Bash, the hook looks the packages up first.

Free, with no telemetry. We claim no detection rate, because none has been measured.

## Install

```sh
claude plugin marketplace add ringosec/scan
claude plugin install ringosec@ringosec
```

It needs `node` 18 or newer on your PATH. Auto-update is off by default for third-party marketplaces, so update it yourself.

## Cursor

The same check for Cursor. **Tested with a stub that follows Cursor's hooks page, not yet in a real Cursor session.**

Copy `plugin/dist/cursor.mjs` from this repo to `~/.cursor/ringosec.mjs`, and add this to `~/.cursor/hooks.json`:

```json
{
  "version": 1,
  "hooks": {
    "beforeShellExecution": [{ "command": "node ./ringosec.mjs", "timeout": 15 }]
  }
}
```

Malware is refused. A warning is sent with `"permission": "allow"`, and Cursor's page does not say whether that skips your approval prompt. When there is nothing to report, the hook gives no answer. To turn it off, remove the entry.

## Codex

The same check for Codex. **Tested with a stub that follows [Codex's hooks page](https://learn.chatgpt.com/docs/hooks), not yet in a real Codex session.**

Copy `plugin/dist/hook.mjs` from this repo to `~/.codex/ringosec.mjs`, and add this to `~/.codex/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "^Bash$", "hooks": [{ "type": "command", "command": "node ~/.codex/ringosec.mjs", "timeout": 15 }] }
    ]
  }
}
```

Then run `/hooks` in Codex and trust the hook: it does not run before that. Malware is refused, and a warning is shown without approving anything. To turn it off, remove the entry.

## What it does

| What it finds | What happens |
|---|---|
| A malware report for the version being installed or updated to | **Blocked** |
| Another known advisory for that version | Warning, with the advisory ids |
| The package has an install script | Warning |
| The version was published less than 72 hours ago | Warning |
| The name is not on the public npm registry | Warning |

Only malware blocks. The hook never approves a command for you: your usual permission prompt stays.

## Which commands are checked

- `npm install`, `i`, `add`, `ci`, `exec`, and the aliases `in`, `ins`, `inst`, `insta`, `instal`, `isnt`, `isnta`, `isntal`, `isntall`, `it`, `install-test`, `ic`, `install-clean`, `isntall-clean`, `clean-install`, `install-ci-test`, `cit`, `clean-install-test`, `sit`
- `npx`, `bunx` (a program already in `node_modules/.bin` is skipped)
- `pnpm add`, `install`, `i`, `dlx`, and `pnpx`
- `yarn add`, `install`, `dlx`, `global add`, and plain `yarn`; the same after `yarn workspace <name>`, and as `yarnpkg`
- `bun add`, `a`, `install`, `i`, `x`
- `deno add`, `install`, `i`, `x` and `run`, for npm packages: `npm:name`, and in `add`, `install` and `x` also a name without a prefix, which Deno takes from npm
- `npm pkg set dependencies.<name>=<version>`, also for `devDependencies` and `optionalDependencies`
- The same commands after `nvm exec`, `fnm exec`, `volta run`, `mise exec --` or `mise x --`, `asdf exec`, `direnv exec`, `doppler run`, `op run` or `dotenv`, and inside the string of `bash -c`, `sh -c` or `zsh -c` (also `-lc`), one level deep, when the string holds no `$` or backtick.
- The command given to `claude mcp add` or `codex mcp add`, such as `claude mcp add docs -- npx -y some-server`
- Updates that name packages: `npm update` (also `up`, `u`, `upgrade`, `udpate`), `pnpm update`, `up`, `upgrade`, `yarn up` (Yarn 4), `yarn upgrade` (Yarn 1), `yarn global upgrade`, `bun update`, `up`
- `npm create`, `npm init <x>`, `npm innit`, `pnpm create`, `yarn create`, `bun create`: the `create-*` package they download and run

A package named through a variable (`npm i $PKG`) is not looked up: you get one "not checked" warning.

An update is checked at the version or tag you wrote. Without one: `yarn up`, `--latest` and `npm update -g` are checked at the newest release, the others at the newest version inside the range in the nearest `package.json`. When that cannot be told (the package is not listed there, the range cannot be read or nothing in it fits, or the command picks workspaces or a global pnpm, Yarn or bun install), the newest release is checked and the warning says so. An update without names, or with a `*` or `!` pattern, gets one "not checked" warning.

A bare install (`npm install`, `npm ci`, `pnpm install`, `yarn`) checks every pinned version in the lockfile, for malware only: `npm-shrinkwrap.json` or `package-lock.json` (lockfileVersion 2 or 3), `pnpm-lock.yaml` (lockfileVersion 9.0) or `yarn.lock`. Older versions and bun lockfiles are not read: you get a "not checked" warning.

Version ranges (`^`, `~`, `x`, `>=`, `<`, `||`, `1 - 2`) are checked at the version npm would pick. For a range that cannot be read, such as one that names a prerelease (`>=1.0.0-rc.1`), the install is blocked only if every published version is reported as malware, and warned otherwise.

## What it does not catch

- Installs inside a script, a Makefile, `npm run`, a git hook, `eval`, `xargs`, `docker`, `$(…)` or backticks; a script piped to a shell (`cat x | bash`); a `-c` string or a script fed with `<<` that holds `$` or a backtick, or one inside another; a package name held in a variable (warned, not checked).
- Installs behind `devbox run` or `nix-shell --run`, in a command string (`mise exec -c`, `doppler run --command`, `watch 'npm i x'`), through `ni` or `nlx`, and `npm audit fix`. `volta install` and `mise use npm:` are read, but not the tools `mise exec` installs by itself or those in `mise.toml`.
- Deno: `jsr:` and URL packages, imports inside a script, `deno create`, and a bare `deno install` (`deno.lock` is not read).
- MCP servers added with `claude mcp add-json` or written into `.mcp.json` or Codex's `config.toml`.
- Packages added by a project tool's own command, such as `astro add` or `storybook add`. Only `expo install`, `nx add` and `ng add` are read. What their install scripts and generators add on top is not.
- `npm link`, and names written as `{a,b}`.
- git, URL, tarball, folder and `workspace:` packages (you get one warning).
- Dependencies of a newly added package. Only the named package is checked.
- What an update changes besides the packages you named, including an update without names. `dedupe`, `yarn upgrade-interactive` without names, `yarn workspaces foreach`.
- `yarn create` with a name that already starts with `create` (Yarn 1 and Yarn 4 run different packages), `bun c`, and the `bun create` names `react`, `next`, `elysia`, `elysia-buchta` and `stric`, which bun handles itself.
- Names an agent writes into `package.json` in an editor, or with `npm pkg set --json dependencies={…}`, until a bare `npm install`, `pnpm install` or `yarn` runs: that checks the new names and ranges, the first 20 of them. With npm that includes `peerDependencies` and top-level `overrides`, with pnpm `peerDependencies`. Nested overrides, overrides that point to git, a URL or a folder, pnpm overrides and Yarn `resolutions` are not checked. With Bun none of these names are checked before the install.
- Installs you type yourself, and other ecosystems.
- Private registries. Names are looked up on the public npm registry only.

This is a seat belt for ordinary installs. It is not a sandbox against an agent that tries to get around it.

## When it cannot check

If OSV or the npm registry is down, slow (more than 8 seconds) or answers with an error, **the command still runs**, and you get a "not checked" warning. If the hook itself crashes or times out, the command also runs. So an offline install from the local cache can run unchecked.

If only the details of an advisory fail to load, a `MAL-` report still blocks, and any other id gets a "not fully checked" warning.

To get past a block you believe is wrong, run the install yourself or disable the plugin.

## Privacy

The names and versions of the packages being installed are sent to `api.osv.dev` and `registry.npmjs.org`. Nothing is sent to Ringo Security.

## Licence

FSL-1.1-ALv2.
