// Which packages would this shell command install or update? Reads the text and package.json only: nothing is ever executed.
// A seat belt for ordinary installs, not a shell: see "What it does not catch" in plugin/README.md.
import { existsSync, readFileSync } from 'node:fs';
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
// `words.stdin` is the here-document or here-string fed to that command.
function split(command) {
  const out = [];
  const heredocs = [];
  let words = [], word = null, quote = null, redirect = null;
  const endWord = () => {
    if (word === null) return;
    if (redirect === '<<' || redirect === '<<-') heredocs.push({ end: word, to: words });
    else if (redirect === '<<<') words.stdin = word;
    else if (!redirect) words.push(word);
    word = redirect = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
    redirect = null;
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
      redirect = operator;
    } else if (c === '\n') {
      endCommand();
      // Heredoc bodies are not commands of this script: each goes to the command it is fed to.
      for (const { end, to } of heredocs.splice(0)) {
        to.stdin = '';
        while (i < command.length) {
          const next = command.indexOf('\n', i + 1);
          const line = command.slice(i + 1, next < 0 ? command.length : next);
          i = next < 0 ? command.length : next;
          if (line.trim() === end) break;
          to.stdin += `${line}\n`;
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
  sync-injected-deps-after-scripts depth tag test-pattern trust-policy trust-policy-exclude trust-policy-ignore-after use-node-version user-agent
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
  // From the parser in Deno's own repo. Its other flags read a value only after `=`.
  deno: ['--config', '-c', '--import-map', '--cert', '--min-dep-age', '--lock', '--log-level', '-L', '--name', '-n', '--root', '--arch', '--os',
    '--location', '--preload', '--require', '--seed', '--conditions', '--ext', '--inspect-publish-uid', '--cpu-prof-dir', '--cpu-prof-interval',
    '--cpu-prof-name'],
};
const DIR_FLAGS = { npm: ['--prefix', '-C'], npx: ['--prefix'], pnpm: ['--prefix', '--dir', '-C'], yarn: ['--prefix', '--cwd'], bun: ['--prefix', '--cwd'], bunx: [], deno: [] };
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
  stdbuf: ['-i', '--input', '-o', '--output', '-e', '--error'],
  caffeinate: ['-t', '-w'],
  watch: ['-n', '--interval', '-q', '--equexit', '-s', '--shotsdir'],
  ...Object.fromEntries(['command', 'nohup', 'setsid', 'corepack', 'if', 'elif', 'while', 'until', 'then', 'do', 'else', '{', '!'].map((w) => [w, []])),
};
// Tools that run the command written after them, and their flags that take a value, from each tool's help or source.
// `before` is what stands between `run` and the command: a version nvm can do without, mise's tools up to a required `--`,
// or direnv's folder. Of the two tools named dotenv, only the Python one has a `run`.
const WRAPPERS = {
  nvm: { run: ['exec'], values: [], before: 'version' },
  fnm: { run: ['exec'], values: ['--using', '--node-dist-mirror', '--fnm-dir', '--log-level', '--arch', '--version-file-strategy', '--resolve-engines'] },
  volta: { run: ['run'], values: ['--node', '--npm', '--pnpm', '--yarn', '--env'] },
  mise: { run: ['exec', 'x'], values: ['-C', '--cd', '-E', '--env', '-j', '--jobs'], before: 'tools' },
  asdf: { run: ['exec'], values: [] },
  direnv: { run: ['exec'], values: [], before: 'folder' },
  doppler: { run: ['run'], values: ['-p', '--project', '-c', '--config', '--fallback', '--passphrase', '--name-transformer', '--mount',
    '--mount-format', '--mount-template', '--mount-max-reads', '--only-secrets', '--format', '--dynamic-ttl', '-t', '--token', '--api-host',
    '--dashboard-host', '--timeout', '--attempts', '--dns-resolver-address', '--dns-resolver-proto', '--dns-resolver-timeout', '--scope', '--config-dir'] },
  op: { run: ['run'], values: ['--env-file', '--environment', '--account', '--config', '--encoding', '--format', '--session'] },
  dotenv: { run: ['run'], optional: true, values: ['-e', '--export', '-v', '-c', '-f', '--file', '--quote'] },
};
// The flags of `claude mcp add` and `codex mcp add` that take a value, and those that take every word up to the next flag.
const MCP_ADD = {
  claude: { values: ['-s', '--scope', '-t', '--transport', '--callback-port', '--client-id'], lists: ['-e', '--env', '-H', '--header'] },
  codex: { values: ['--env', '--url', '--bearer-token-env-var', '--oauth-client-id', '--oauth-client-secret', '--oauth-resource', '-c', '--config'], lists: [] },
};
const SHELLS = ['bash', 'sh', 'zsh'];
// A `$NAME`, `${NAME}` or `$1` in a word, not `$(…)`.
const VARIABLE = /\$[\w{@*]/;

// Where the command a wrapper runs starts, or null when `words[from]` does not run one.
function wrapped(words, from, { run, values, before, optional }) {
  let i = from + 1;
  const flags = () => {
    while (words[i]?.startsWith('-') && words[i] !== '--') i += values.includes(words[i]) && !words[i + 1]?.startsWith('-') ? 2 : 1;
  };
  flags();
  if (run.includes(words[i])) i++;
  else if (!optional) return null;
  if (before === 'tools') {
    const end = words.indexOf('--', i);
    return end < 0 ? null : end + 1;
  }
  flags();
  if (words[i] === '--') i++;
  if (before === 'folder') i++;
  if (before === 'version') {
    // The word before a command is the version or alias. nvm runs without one too.
    const word = words[i] ?? '';
    const name = basename(word);
    if (!Object.hasOwn(VALUE_FLAGS, name) && !Object.hasOwn(PREFIXES, name) && !SHELLS.includes(name) && !['pnpx', 'yarnpkg'].includes(name)) i++;
    if (words[i] === '--') i++;
  }
  return i;
}

// Where the command of an MCP server being added starts: the second word that is no flag, after the server's name.
function mcpServerCommand(words, from, { values, lists }) {
  let i = words.indexOf('mcp', from + 1) + 1;
  if (!i || words[i] !== 'add') return null;
  let named = false, flags = true;
  for (i++; i < words.length; i++) {
    const word = words[i];
    if (flags && word === '--') flags = false;
    else if (flags && word.startsWith('-')) {
      if (values.includes(word)) i++;
      else if (lists.includes(word)) while (words[i + 1] !== undefined && !words[i + 1].startsWith('-')) i++;
    } else if (named) return i;
    else named = true;
  }
  return null;
}

// The string of `sh -c '…'` or the script fed to `sh`, or null when there is none or it is not literal.
function shellString(args, stdin) {
  let command = false, fed = false;
  const literal = (text) => (text !== undefined && !/[$`]/.test(text) ? text : null);
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const last = word === '--' || word === '-'; // the end of the flags
    if (!last && /^[-+]./.test(word)) {
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(word)) command = true;
      if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(word)) fed = true;
      if (/^[-+][a-zA-Z]*[oO]$/.test(word) || word === '--rcfile' || word === '--init-file') i++;
      continue;
    }
    const text = last ? args[i + 1] : word;
    if (command) return literal(text);
    return fed || text === undefined ? literal(stdin) : null; // a script file is not read
  }
  return command ? null : literal(stdin);
}

const NAME = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~_-][a-z0-9._~-]*$/i;

export const isPackageName = (name) => typeof name === 'string' && name.length <= 214 && NAME.test(name);

// A package spec: { name, spec } from the registry, 'other' for git/URL/folder, null for what we cannot read.
export function readSpec(word) {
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
  const names = [], packages = [], flags = new Map();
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
    flags.set(flag, eq < 0 ? args[i + 1] : word.slice(eq + 1));
    if ((flag === '-p' && !(tool === 'bun' && !run)) || flag === '--package') {
      const v = value();
      if (v !== undefined) packages.push(v);
    } else if (DIR_FLAGS[tool].includes(flag)) dir = value() ?? null;
    else if (takesValue(tool, flag, args[i + 1])) value();
    else if (flag === '-g' || flag === '--global') global = true;
    else if (['-v', '--version', '-h', '--help'].includes(flag)) info = true;
  }
  return { names, packages, flags, dir, global, info };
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

// What each tool calls "update".
const UPDATE = { npm: ['update', 'u', 'up', 'upgrade', 'udpate'], pnpm: ['update', 'up', 'upgrade'], yarn: ['up', 'upgrade'], bun: ['update', 'up'] };

// The range package.json gives `name`, in the nearest package.json at or above `dir`.
function declared(dir, name) {
  for (let at = dir; at; at = dirname(at) === at ? null : dirname(at)) {
    let text;
    try { text = readFileSync(join(at, 'package.json'), 'utf8'); } catch { continue; }
    try {
      const json = JSON.parse(text.replace(/^\uFEFF/, ''));
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        if (typeof json[field]?.[name] === 'string') return json[field][name];
      }
    } catch { /* not readable: the range is unknown */ }
    return null;
  }
  return null;
}

// Which version an update of `word` fetches, from each tool's help: a written version or tag; else the newest release
// (`yarn up`, --latest, `npm update -g`); else the newest inside the range in package.json. `guess`: not knowable here.
function updateSpec(word, { tool, verb, flags, global, elsewhere, dir }) {
  const found = readSpec(word);
  if (!found || found === 'other' || found.spec) return found;
  const { name } = found;
  if (global) return tool === 'npm' ? found : { name, guess: true };
  if ((tool === 'yarn' && verb === 'up' && !flags.has('-R') && !flags.has('--recursive'))
    || (tool !== 'npm' && (flags.has('--latest') || flags.has('-L')))) return found;
  if (tool === 'pnpm' && flags.get('--tag')) return { name, spec: flags.get('--tag') };
  // Another workspace's package.json decides.
  const several = elsewhere || ['-r', '--recursive', '-F', '--filter', '--filter-prod', '-w', '--workspace', '--workspaces'].some((f) => flags.has(f));
  const range = several ? null : declared(dir, name);
  if (range === null || range.startsWith('catalog:')) return { name, guess: true };
  const inside = readSpec(`${name}@${range}`); // an alias names another package
  return inside?.spec ? { ...inside, ranged: true } : inside;
}

// What one tool invocation does: { run: words } runs packages, { add: words } adds them, { update: words } updates them,
// { lock: true } installs a lockfile.
function classify(tool, args) {
  if (tool === 'npx' || tool === 'bunx') return { kind: 'run', args, local: true };
  const at = subcommand(args, tool);
  const sub = args[at];
  const rest = at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 1)];
  if (tool === 'deno') {
    if (['add', 'install', 'i'].includes(sub)) return { kind: 'add', args: rest };
    if (sub === 'x') return { kind: 'run', args: rest, local: true };
    return sub === 'run' || sub?.startsWith('npm:') ? { kind: 'run', args: sub === 'run' ? rest : args } : null;
  }
  if (tool === 'yarn') {
    if (at < 0) return { kind: 'lock', args: rest };
    // `yarn workspace <name> <command>` is that yarn command, run in one workspace.
    if (sub === 'workspace' && args.length > at + 2) {
      const inner = classify(tool, [...args.slice(0, at), ...args.slice(at + 2)]);
      return inner && { ...inner, elsewhere: true };
    }
    if (sub === 'global' && args[at + 1] === 'add') return { kind: 'add', args: args.slice(at + 2) };
    if (sub === 'global' && args[at + 1] === 'upgrade') return { kind: 'update', args: args.slice(at + 2), verb: 'upgrade', global: true };
    if (sub === 'install') return { kind: 'lock', args: rest };
  }
  if (UPDATE[tool].includes(sub)) return { kind: 'update', args: rest, verb: sub };
  if (sub === 'create' || (tool === 'npm' && (sub === 'init' || sub === 'innit'))) return { kind: 'create', args: rest };
  if (sub === 'add' || (tool === 'bun' && sub === 'a')) return { kind: 'add', args: rest };
  if ((sub === 'install' || sub === 'i' || (tool === 'npm' && NPM_INSTALL.includes(sub))) && tool !== 'yarn') return { kind: 'add', args: rest, bare: true };
  // `npm pkg set dependencies.x=1` writes the package.json that the install after it reads.
  if (tool === 'npm' && sub === 'pkg' && args[at + 1] === 'set') return { kind: 'set', args: [...args.slice(0, at), ...args.slice(at + 2)] };
  if (tool === 'npm' && NPM_CI.includes(sub)) return { kind: 'lock', args: rest };
  if (tool === 'npm' && (sub === 'exec' || sub === 'x')) return { kind: 'run', args: rest, local: true };
  if ((tool === 'pnpm' || tool === 'yarn') && sub === 'dlx') return { kind: 'run', args: rest };
  if (tool === 'bun' && sub === 'x') return { kind: 'run', args: rest, local: true };
  return null;
}

// Project tools that install the npm packages named after one of their own commands. Their docs and source take the word as
// the package name; `astro add` turns short names into others, so it is not here. nx and ng add one package.
const FRAMEWORK_ADD = { expo: 'install', nx: 'add', ng: 'add', '@angular/cli': 'add' };
// Tool managers that install npm packages: volta takes every name but its own four for one, mise those after `npm:`.
// `values` are the flags with a value, from their source and docs.
const MANAGER_ADD = {
  volta: { run: ['install'], values: [] },
  mise: { run: ['use', 'u', 'install', 'i'], values: ['-C', '--cd', '-E', '-e', '--env', '-j', '--jobs', '-p', '--path', '--minimum-release-age', '--remove',
    '--postinstall', '--tool-option', '--shared'] },
};
const RUNS_A_BIN = { npx: [], bunx: [], npm: ['exec', 'x'], pnpm: ['exec', 'dlx', 'run'], yarn: ['exec', 'dlx', 'run'], bun: ['x', 'run'] };

// The npm packages volta or mise is asked to install. mise allows options in brackets after the name: `npm:x[os=linux]@1`.
function managerAdds(tool, args) {
  if (!Object.hasOwn(MANAGER_ADD, tool)) return [];
  const { run, values } = MANAGER_ADD[tool];
  const [verb, ...names] = args.filter((word, i) => !word.startsWith('-') && !values.includes(args[i - 1]));
  if (!run.includes(verb)) return [];
  return tool === 'volta' ? names.filter((name) => !/^(node|npm|pnpm|yarn)(@|$)/.test(name))
    : names.filter((name) => name.startsWith('npm:')).map((name) => name.replace(/^([^[]*)\[.*\]/, '$1'));
}

// The packages such a tool is asked to install, started directly or through a package manager.
function frameworkAdds(tool, args) {
  let i = 0, program = tool;
  if (Object.hasOwn(RUNS_A_BIN, tool)) {
    const flags = () => {
      for (; args[i]?.startsWith('-'); i++) {
        if (args[i] === '--') { i++; break; }
        if (['-p', '--package'].includes(args[i]) || takesValue(tool, args[i], args[i + 1]) || DIR_FLAGS[tool].includes(args[i])) i++;
      }
    };
    flags();
    if (tool === 'yarn' && args[i] === 'workspace') { i += 2; flags(); }
    if (RUNS_A_BIN[tool].includes(args[i])) { i++; flags(); }
    else if (tool === 'npm') return []; // the others also run a bin without a verb
    program = (args[i++] ?? '').replace(/(.)@.*$/, '$1');
  }
  if (!Object.hasOwn(FRAMEWORK_ADD, program) || args[i] !== FRAMEWORK_ADD[program]) return [];
  const names = [];
  for (i++; i < args.length && args[i] !== '--'; i++) { // after `--` come the package manager's own flags
    if (args[i] === '--registry') i++;
    else if (!args[i].startsWith('-')) names.push(args[i]);
  }
  return program === 'expo' ? names : names.slice(0, 1);
}

// The npm package a word of a deno command names, or null: a script, a URL and `jsr:` are not npm's. Its version may be
// followed by a path, `npm:cowsay@1.5.0/cowthink`. `bare`: a name without `npm:` counts too.
function denoSpec(word, bare) {
  const [, alias = '', prefix, name, version = ''] = /^([^:]+@)?(npm:)?\/?((?:@[^/@]+\/)?[^/@:]+)(@[^/:]*)?(?:\/.*)?$/.exec(word) ?? [];
  return name && (prefix || (bare && !alias && !/^\.|\.[cm]?[jt]sx?$/.test(name))) ? `${name}${version}` : null;
}

// The package that one `key=value` of `npm pkg set` adds, or null. npm splits the key at its dots, so a name with a dot
// stands in brackets. With --json the value is in quotes.
function pkgSetSpec(word) {
  const [, dotted, bracketed, value] = /^(?:d|devD|optionalD|peerD)ependencies(?:\.([^.[\]=]+)|\[([^\]]+)\])=(.*)$/.exec(word) ?? [];
  const name = dotted ?? bracketed;
  return name ? `${name}@${value.replace(/^"(.*)"$/, '$1')}` : null;
}

// Returns { packages: [{ name, spec?, ranged?, guess? }], locks: [{ tool, dir }], other, unnamed? }, where `other` counts
// git, URL, tarball, folder and workspace specs, `unnamed` is an update of many packages, `variable` a package named
// through a variable, and `dir` is null when the folder is not literal.
export function parse(command, cwd = process.cwd()) {
  const packages = new Map(), locks = new Map();
  let other = 0, unnamed = false, variable = false;
  const take = (word, found = readSpec(word)) => {
    if (found === 'other') other++;
    else if (found) packages.set(`${found.name}@${found.spec ?? ''}`, found);
    else if (VARIABLE.test(word)) variable = true;
  };

  // `inner` is true for the string of `sh -c` or a script fed to `sh`, which is read one level deep.
  function read(command, here, inner) {
    let pushed = []; // the folders `popd` goes back to
    const subshells = [];
    for (const words of split(command)) {
      if (words === '(') { subshells.push([here, [...pushed]]); continue; }
      if (words === ')') { if (subshells.length) [here, pushed] = subshells.pop(); continue; }

      let i = 0, lookupOnly = false, prefix = null, duration = false;
      for (; i < words.length; i++) {
        const word = words[i];
        if (/^[A-Za-z_]\w*=/.test(word)) continue;
        if (word === 'function') { i++; prefix = null; continue; } // and its name
        const wrapper = basename(word);
        const at = Object.hasOwn(WRAPPERS, wrapper) ? wrapped(words, i, WRAPPERS[wrapper])
          : Object.hasOwn(MCP_ADD, wrapper) ? mcpServerCommand(words, i, MCP_ADD[wrapper]) : null;
        if (at !== null) { i = at - 1; prefix = null; continue; }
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

      let tool = basename(program).replace(/\.cmd$/i, '');
      if (prefix === 'corepack') tool = tool.replace(/^(npm|npx|pnpm|pnpx|yarn|yarnpkg)@.*$/, '$1');
      if (SHELLS.includes(tool)) {
        const text = inner ? null : shellString(args, words.stdin);
        if (text !== null) read(text, here, true);
        continue;
      }
      if (tool === 'yarnpkg') tool = 'yarn';
      if (tool === 'pnpx') { tool = 'pnpm'; args = ['dlx', ...args]; }
      [...frameworkAdds(tool, args), ...managerAdds(tool, args)].forEach((word) => take(word));
      if (!Object.hasOwn(VALUE_FLAGS, tool)) continue;
      const action = classify(tool, args);
      if (!action) continue;
      let { names, packages: flagged, flags, dir, global, info } = readArgs(action.args, tool, action.kind === 'run' || action.kind === 'create');
      if (tool === 'deno') {
        // `deno add x` and `deno x x` mean npm's x; `deno run x`, `install -g x` and `install -e x` a script.
        const bare = (action.kind === 'add' && !global && !flags.has('-e') && !flags.has('--entrypoint') && !flags.has('--jsr')) || !!action.local;
        [names, flagged] = [names, flagged].map((words) => words.map((word) => (VARIABLE.test(word) && (bare || word.includes('npm:')) ? word : denoSpec(word, bare))).filter(Boolean));
        if (action.kind === 'add' && !names.length) continue; // deno.lock is not read
      }
      const where = dir === undefined ? here : literalDir(here, dir);

      if (action.kind === 'create') {
        const spec = names.length ? createSpec(names[0], tool, where) : null;
        if (spec && !VARIABLE.test(spec) && readSpec(spec) !== 'other') take(spec);
      } else if (action.kind === 'run') {
        if (flagged.length) flagged.forEach((word) => take(word));
        else for (const word of names) {
          if (!(action.local && isPackageName(word) && !word.includes('/') && word.indexOf('@') < 0 && isLocalBin(word, where))) take(word);
        }
      } else if (action.kind === 'update') {
        // A pattern such as `@scope/*` or `!name` stands for many packages.
        const many = names.filter((word) => word.startsWith('!') || word.includes('*'));
        if ((many.length || !names.length) && !info) unnamed = true;
        const how = { tool, verb: action.verb, flags, global: global || action.global, elsewhere: action.elsewhere, dir: where };
        for (const word of names) if (!many.includes(word)) take(word, updateSpec(word, how));
      } else if (action.kind === 'set') {
        for (const spec of names.map(pkgSetSpec)) if (spec) take(spec);
      } else if (action.kind === 'add' && names.length) names.forEach((word) => take(word));
      else if ((action.kind === 'lock' || action.bare) && !global && !info) {
        const lockTool = tool === 'npx' ? 'npm' : tool;
        const key = `${lockTool}:${where}`;
        // Unlike `npm ci`, a bare `npm install` also adds what package.json names and the lockfile does not have yet. So do pnpm
        // and Yarn, unless a flag makes them stop at such a lockfile.
        const frozen = ['--frozen-lockfile', '--immutable'].some((f) => flags.has(f) && flags.get(f) !== 'false');
        const edited = (lockTool === 'npm' ? action.bare : lockTool !== 'bun' && !frozen) || locks.get(key)?.edited;
        locks.set(key, { tool: lockTool, dir: where, ...(edited && { edited }) });
      }
    }
  }

  read(String(command ?? ''), cwd, false);
  return { packages: [...packages.values()], locks: [...locks.values()], other, ...(unnamed && { unnamed }), ...(variable && { variable }) };
}
