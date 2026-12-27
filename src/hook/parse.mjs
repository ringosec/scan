// Which packages would this shell command install? Reads the text only: nothing is ever executed.
// A seat belt for ordinary installs, not a shell: see "Not caught" in plugin/README.md.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// The last ')' of the `((…))` that opens at `from`, or -1 when these are two subshells.
function arithmeticEnd(command, from) {
  for (let i = from + 2, depth = 0; i < command.length; i++) {
    if (command[i] === '(') depth++;
    else if (command[i] === ')' && depth-- === 0) return command[i + 1] === ')' ? i + 1 : -1;
  }
  return -1;
}

// Simple commands as arrays of words, with '(' and ')' kept so a subshell's `cd` or `pushd` can be undone.
function split(command) {
  const out = [];
  const heredocs = [];
  let words = [], word = null, quote = null, redirect = false, heredoc = false;
  const endWord = () => {
    if (word === null) return;
    if (heredoc) heredocs.push(word);
    else if (!redirect) words.push(word);
    word = null;
    redirect = heredoc = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
    redirect = heredoc = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && '"\\$`\n'.includes(command[i + 1])) { if (command[++i] !== '\n') word += command[i] ?? ''; }
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '\\') { const next = command[++i]; if (next && next !== '\n') word = (word ?? '') + next; }
    else if (c === ' ' || c === '\t' || c === '\r') endWord();
    else if (c === '#' && word === null) { while (i + 1 < command.length && command[i + 1] !== '\n') i++; }
    else if (c === '(' && command[i + 1] === '(' && arithmeticEnd(command, i) > 0) { i = arithmeticEnd(command, i); }
    else if (c === '<' || c === '>' || (c === '&' && command[i + 1] === '>')) {
      if (/^\d+$/.test(word ?? '')) word = null; // the 2 of 2>&1
      endWord();
      const [operator] = /^(<<<|<<-?|&>>?|>>|>&|<&|>\||<>|[<>])/.exec(command.slice(i, i + 3));
      i += operator.length - 1;
      redirect = true;
      heredoc = operator === '<<' || operator === '<<-';
    } else if (c === '\n') {
      endCommand();
      // Skip heredoc bodies: they are data, not commands.
      for (const end of heredocs.splice(0)) {
        while (i < command.length) {
          const next = command.indexOf('\n', i + 1);
          const line = command.slice(i + 1, next < 0 ? command.length : next);
          i = next < 0 ? command.length : next;
          if (line.trim() === end) break;
        }
      }
    } else if (';|&'.includes(c)) endCommand();
    else if (c === '(' || c === ')') { endCommand(); out.push(c); }
    else word = (word ?? '') + c;
  }
  endCommand();
  return out;
}

// Every npm config that takes a value: a value read as a package name would be sent to OSV and npm.
const NPM_VALUE_FLAGS = ['-c', '-L', '-m', '-w', '--filter', ...`_auth access allow-directory allow-file allow-git allow-remote
  allow-scripts also audit-level auth-type before ca cache cache-max cache-min cafile call cert cidr cpu depth diff
  diff-dst-prefix diff-src-prefix diff-unified editor expect-result-count expires fetch-retries fetch-retry-factor
  fetch-retry-maxtimeout fetch-retry-mintimeout fetch-timeout git globalconfig heading https-proxy include
  init-author-email init-author-name init-author-url init-license init-module init-type init-version install-strategy
  key libc local-address location lockfile-version loglevel logs-dir logs-max maxsockets message min-release-age
  min-release-age-exclude name node-gyp node-options noproxy omit only orgs os otp pack-destination
  packages-and-scopes-permission password preid provenance-file proxy registry replace-registry-host save-prefix
  sbom-format sbom-type scope scopes script-shell searchexclude searchlimit searchopts searchstaleness shell tag
  tag-version-prefix token-description umask user-agent userconfig viewer which workspace`.split(/\s+/).map((f) => `--${f}`)];
// From the help and the config types of pnpm 9 to 12. `--no-proxy` takes a value only in 12, so it is left out.
const PNPM_VALUE_FLAGS = ['-F', ...`allow-build audit-level cache-dir catalog-mode changed-files-ignore-pattern child-concurrency config-dir
  cpu dlx-cache-max-age env-file fetch-min-speed-ki-bps fetch-timeout fetch-warn-timeout-ms fetching-concurrency filter filter-prod
  git-shallow-hosts global-bin-dir global-dir global-path global-pnpmfile global-virtual-store-dir hoist-pattern hoisting-limits http-proxy
  https-proxy init-type libc lockfile-dir lockfile-directory loglevel maxsockets merge-git-branch-lockfiles-branch-pattern
  minimum-release-age minimum-release-age-exclude modules-cache-max-age modules-dir network-concurrency node-download-mirrors
  node-linker node-package-map-type noproxy npm-path npmrc-auth-file only-built-dependencies os pack-destination pack-gzip-level
  package-import-method patches-dir peers-suffix-max-length pm-on-fail pnpmfile pnpr-server public-hoist-pattern publish-branch
  registry reporter resolution-mode runtime-on-fail save-catalog-name save-prefix script-shell state-dir store-dir
  sync-injected-deps-after-scripts tag test-pattern trust-policy trust-policy-exclude trust-policy-ignore-after use-node-version user-agent
  virtual-store-dir virtual-store-dir-max-length virtual-store-type workspace-concurrency workspace-packages`.split(/\s+/).map((f) => `--${f}`)];
const VALUE_FLAGS = {
  npm: NPM_VALUE_FLAGS,
  npx: NPM_VALUE_FLAGS,
  pnpm: PNPM_VALUE_FLAGS,
  yarn: ['--registry', '--mode', '--cache-folder', '--global-folder', '--https-proxy', '--link-folder', '--modules-folder', '--mutex',
    '--network-concurrency', '--network-timeout', '--otp', '--preferred-cache-folder', '--proxy', '--use-yarnrc'],
  // Not `-c`, `--config` or `--catalog`: bun reads their value only after `=`.
  bun: ['--registry', '--filter', '-F', '--backend', '--ca', '--cache-dir', '--cafile', '--concurrent-scripts', '--cpu', '--env-file', '--libc',
    '--linker', '--minimum-release-age', '--minimum-release-age-excludes', '--network-concurrency', '--omit', '--os'],
  bunx: [],
};
const DIR_FLAGS = { npm: ['--prefix', '-C'], npx: ['--prefix'], pnpm: ['--prefix', '--dir', '-C'], yarn: ['--prefix', '--cwd'], bun: ['--prefix', '--cwd'], bunx: [] };
// `--color` may stand alone, so the next word is its value only when it is a colour setting.
const COLORS = { npm: /^(always|true|false)$/, npx: /^(always|true|false)$/, pnpm: /^(always|auto|never)$/ };
const takesValue = (tool, flag, next) => VALUE_FLAGS[tool].includes(flag) || (flag === '--color' && !!COLORS[tool]?.test(next));
// Words that may stand before a command, each with its own flags that take a value.
const PREFIXES = {
  sudo: ['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-D', '--chdir', '-U', '--other-user',
    '-r', '--role', '-t', '--type', '-T', '--command-timeout', '-R', '--chroot'],
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'],
  time: ['-f', '--format', '-o', '--output'],
  timeout: ['-s', '--signal', '-k', '--kill-after'],
  nice: ['-n', '--adjustment'],
  exec: ['-a'],
  ...Object.fromEntries(['command', 'nohup', 'corepack', 'if', 'elif', 'while', 'until', 'then', 'do', 'else', '{', '!'].map((w) => [w, []])),
};
const NAME = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~_-][a-z0-9._~-]*$/i;

export const isPackageName = (name) => typeof name === 'string' && name.length <= 214 && NAME.test(name);

// A package spec: { name, spec } from the registry, 'other' for git/URL/folder, null for what we cannot read.
function readSpec(word) {
  if (/[$`]/.test(word)) return null;
  if (/^(\.|\/|~|git@|[a-z+]+:)|:\/\/|\.(tgz|tar|tar\.gz)$/i.test(word) && !word.startsWith('npm:')) return 'other';
  const text = word.replace(/^npm:/, '');
  const at = text.indexOf('@', 1);
  const name = at < 0 ? text : text.slice(0, at);
  const spec = at < 0 ? undefined : text.slice(at + 1);
  if (spec?.startsWith('npm:')) return readSpec(spec); // alias: check the real name
  if (spec && /^(\.|\/|~\/|git@|[a-z+]+:)/i.test(spec)) return 'other';
  if (isPackageName(name)) return spec ? { name, spec } : { name };
  return !name.startsWith('@') && name.includes('/') ? 'other' : null; // user/repo
}

// Names `bun create` handles itself instead of running a create-* package.
const BUN_OWN = ['react', 'next', 'elysia', 'elysia-buchta', 'stric'];

// The package `<tool> create <word>` downloads and runs, or null when it is not one from the registry.
function createSpec(word, tool, dir) {
  const [, scope, scoped, plain, version = ''] = /^(?:(@[^@/]+)(?:\/([^@/]+))?|([^@/.~][^@/:]*))(@[^/:]*)?$/.exec(word) ?? [];
  if (!scope && !plain) return null;
  if (tool === 'bun' && (BUN_OWN.includes(word) || /\.[jt]sx$/.test(word)
    || [dir, homedir()].some((d) => d && existsSync(join(d, '.bun-create', word))))) return null;
  const name = scoped ?? plain;
  // Yarn 1 adds `create-` again and Yarn 4 does not, so which package runs is unknown.
  if (tool === 'yarn' && /^create(-|$)/.test(name)) return null;
  const full = !name ? 'create' : tool === 'pnpm' && name.startsWith('create-') ? name : `create-${name}`;
  return `${scope ? `${scope}/` : ''}${full}${version}`;
}

// Flags out, positionals in. `run` is a command that runs one package: the words after it are its own.
function readArgs(args, tool, run) {
  const names = [], packages = [];
  let dir, global = false, info = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === '--') {
      if (!run) names.push(...args.slice(i + 1));
      else if (!names.length && args[i + 1]) names.push(args[i + 1]);
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      names.push(word);
      if (run) break;
      continue;
    }
    const eq = word.indexOf('=');
    const flag = eq < 0 ? word : word.slice(0, eq);
    const value = () => (eq < 0 ? args[++i] : word.slice(eq + 1));
    if (flag === '-p' || flag === '--package') {
      const v = value();
      if (v !== undefined) packages.push(v);
    } else if (DIR_FLAGS[tool].includes(flag)) dir = value() ?? null;
    else if (takesValue(tool, flag, args[i + 1])) value();
    else if (flag === '-g' || flag === '--global') global = true;
    else if (['-v', '--version', '-h', '--help'].includes(flag)) info = true;
  }
  return { names, packages, dir, global, info };
}

// The subcommand is the first word that is not a flag or a flag's value.
function subcommand(args, tool) {
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('-')) return i;
    if (takesValue(tool, args[i], args[i + 1]) || DIR_FLAGS[tool].includes(args[i])) i++;
  }
  return -1;
}

const literalDir = (cwd, dir) => (cwd === null || !dir || dir === '-' || /^~|[$`*?]/.test(dir) ? null : resolve(cwd, dir));

// Is `npx name` a program that is already installed here?
function isLocalBin(name, cwd) {
  for (let dir = cwd; dir; dir = dirname(dir) === dir ? null : dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', '.bin', name))) return true;
  }
  return false;
}

// The aliases in npm's own lib/utils/cmd-list.js.
const NPM_INSTALL = ['in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'it', 'install-test'];
const NPM_CI = ['ci', 'ic', 'install-clean', 'isntall-clean', 'clean-install', 'install-ci-test', 'cit', 'clean-install-test', 'sit'];

// What one tool invocation does: { run: words } runs packages, { add: words } adds them, { lock: true } installs a lockfile.
function classify(tool, args) {
  if (tool === 'npx' || tool === 'bunx') return { kind: 'run', args, local: true };
  const at = subcommand(args, tool);
  const sub = args[at];
  const rest = at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 1)];
  if (tool === 'yarn') {
    if (at < 0) return { kind: 'lock', args: rest };
    // `yarn workspace <name> <command>` is that yarn command, run in one workspace.
    if (sub === 'workspace' && args.length > at + 2) return classify(tool, [...args.slice(0, at), ...args.slice(at + 2)]);
    if (sub === 'global' && args[at + 1] === 'add') return { kind: 'add', args: args.slice(at + 2) };
    if (sub === 'install') return { kind: 'lock', args: rest };
  }
  if (sub === 'create' || (tool === 'npm' && (sub === 'init' || sub === 'innit'))) return { kind: 'create', args: rest };
  if (sub === 'add' || (tool === 'bun' && sub === 'a')) return { kind: 'add', args: rest };
  if ((sub === 'install' || sub === 'i' || (tool === 'npm' && NPM_INSTALL.includes(sub))) && tool !== 'yarn') return { kind: 'add', args: rest, bare: true };
  if (tool === 'npm' && NPM_CI.includes(sub)) return { kind: 'lock', args: rest };
  if (tool === 'npm' && (sub === 'exec' || sub === 'x')) return { kind: 'run', args: rest, local: true };
  if ((tool === 'pnpm' || tool === 'yarn') && sub === 'dlx') return { kind: 'run', args: rest };
  if (tool === 'bun' && sub === 'x') return { kind: 'run', args: rest, local: true };
  return null;
}

// Returns { packages: [{ name, spec? }], locks: [{ tool, dir }], other }, where `other` counts
// git, URL, tarball, folder and workspace specs, and `dir` is null when the folder is not literal.
export function parse(command, cwd = process.cwd()) {
  const packages = new Map(), locks = new Map();
  let other = 0, here = cwd, pushed = []; // `pushed` holds the folders `popd` goes back to
  const subshells = [];
  const take = (word) => {
    const found = readSpec(word);
    if (found === 'other') other++;
    else if (found) packages.set(`${found.name}@${found.spec ?? ''}`, found);
  };

  for (const words of split(String(command ?? ''))) {
    if (words === '(') { subshells.push([here, [...pushed]]); continue; }
    if (words === ')') { if (subshells.length) [here, pushed] = subshells.pop(); continue; }

    let i = 0, lookupOnly = false, prefix = null, duration = false;
    for (; i < words.length; i++) {
      const word = words[i];
      if (/^[A-Za-z_]\w*=/.test(word)) continue;
      if (Object.hasOwn(PREFIXES, word)) { prefix = word; duration = word === 'timeout'; continue; }
      if (prefix && word.startsWith('-')) {
        if (PREFIXES[prefix].includes(word)) i++;
        else if (prefix === 'command' && (word === '-v' || word === '-V')) lookupOnly = true; // `command -v yarn`
        continue;
      }
      if (duration) { duration = false; continue; } // the 60 of `timeout 60`
      break;
    }
    let [program, ...args] = words.slice(i);
    if (!program || lookupOnly) continue;
    if (program === 'cd') { here = literalDir(here, args.find((a) => a === '-' || !a.startsWith('-'))); continue; }
    if (program === 'pushd' || program === 'popd') {
      const rest = args[0] === '--' ? args.slice(1) : args;
      // `+N`, `-n` or a bare `pushd` reorder or trim the list in ways not followed here: forget all of it.
      if (program === 'pushd' ? !rest.length || /^[+-]/.test(rest[0]) : rest.length) { here = null; pushed = []; }
      else if (program === 'popd') here = pushed.pop() ?? null;
      else { pushed.push(here); here = literalDir(here, rest[0]); }
      continue;
    }

    let tool = basename(program);
    if (tool === 'yarnpkg') tool = 'yarn';
    if (tool === 'pnpx') { tool = 'pnpm'; args = ['dlx', ...args]; }
    if (!Object.hasOwn(VALUE_FLAGS, tool)) continue;
    const action = classify(tool, args);
    if (!action) continue;
    const { names, packages: flagged, dir, global, info } = readArgs(action.args, tool, action.kind === 'run' || action.kind === 'create');
    const where = dir === undefined ? here : literalDir(here, dir);

    if (action.kind === 'create') {
      const spec = names.length ? createSpec(names[0], tool, where) : null;
      if (spec && readSpec(spec) !== 'other') take(spec);
    } else if (action.kind === 'run') {
      if (flagged.length) flagged.forEach(take);
      else for (const word of names) {
        if (!(action.local && isPackageName(word) && !word.includes('/') && word.indexOf('@') < 0 && isLocalBin(word, where))) take(word);
      }
    } else if (action.kind === 'add' && names.length) names.forEach(take);
    else if ((action.kind === 'lock' || action.bare) && !global && !info) {
      const lockTool = tool === 'npx' ? 'npm' : tool;
      locks.set(`${lockTool}:${where}`, { tool: lockTool, dir: where });
    }
  }
  return { packages: [...packages.values()], locks: [...locks.values()], other };
}
