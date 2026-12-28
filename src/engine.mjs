// Lint a local git repo, TS included, with the family's published security plugins.
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ESLint } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import mcp from 'eslint-plugin-mcp-sdk-security';
import node from 'eslint-plugin-node-security';
import secure from 'eslint-plugin-secure-coding';
import { plainFinding } from './message.mjs';
import { submodulesOf } from './checkout.mjs';
import { sqlConfig, SQL_RULES } from './sql-rules.mjs';

const CODE = /\.(c|m)?(j|t)sx?$/;
// A program such as bin/www or a command line tool has no extension: its first line says what runs it.
const NOEXT = '**/!(*.*)';
const RUNS_JS = /^#!\s*(?:\S*\/env\s+(?:(?:-\S+|\w+=\S*)\s+)*)?(?:\S*\/)?(?:node|nodejs|bun|deno|tsx)(?=\s|$)/;
// Reads the first line only. A link is not followed.
const isProgram = (path) => {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  const fd = openSync(path, 'r'), head = Buffer.alloc(256);
  try { return RUNS_JS.test(head.toString('utf8', 0, readSync(fd, head)).split('\n')[0]); }
  finally { closeSync(fd); }
};
// ponytail: fixtures, copied third-party code and build output are not the repo's own runtime code; counted as skipped, not linted.
const SKIP = /(^|\/)(node_modules|dist|fixtures?|__fixtures__|[a-z-]*corpus|benchmarks\/suites|test-files|\.next|\.yarn\/(?:releases|plugins|sdks))\/|(?:^|\/)\.pnp\.(?:cjs|loader\.mjs)$|\.d\.(c|m)?ts$|\.min\.[cm]?js$/;

const configWithoutMcp = [
  { files: ['**/*.{js,mjs,cjs,jsx}', NOEXT], languageOptions: { ecmaVersion: 'latest', sourceType: 'module', parserOptions: { ecmaFeatures: { jsx: true } } } },
  { files: ['**/*.cjs'], languageOptions: { sourceType: 'commonjs' } },
  { files: ['**/*.{ts,mts,cts,tsx}'], languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' } },
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  node.configs.recommended, secure.configs.recommended, sqlConfig,
];
export const config = [...configWithoutMcp, mcp.configs.recommended];

const RULES = new Map(config.flatMap((c) => Object.entries(c.plugins ?? {}))
  .flatMap(([plugin, { rules }]) => Object.entries(rules).map(([name, rule]) => [`${plugin}/${name}`, rule.meta])));
/** What a rule says about itself: nothing here depends on a finding. A rule whose messages name different scores has none. */
export function aboutRule(id) {
  const { docs, messages } = RULES.get(id);
  const scores = new Set(Object.values(messages).map((m) => / CVSS:([\d.]+) \|/.exec(m)?.[1]).filter(Boolean));
  return { description: docs.description, cwe: docs.cwe, url: docs.url, cvss: docs.cvss ?? (scores.size === 1 ? Number([...scores][0]) : undefined) };
}

// The MCP rules can take half of a scan. They are left out only when git read every tracked file of the
// whole repo and none mentions MCP; exit 1 with a message on stderr means it could not read one.
const mentionsMcp = (dir) => {
  const r = spawnSync('git', ['grep', '-qiF', '-e', 'mcp', '-e', 'modelcontextprotocol', '--', ':/'], { cwd: dir, encoding: 'utf8' });
  return r.status !== 1 || r.stderr !== '';
};

// `build`, `coverage` and `out` are ordinary folder names too: build output only next to a package.json.
// `vendor` and `vendored` too, also at the root of the repo: a shop's own code can be in src/vendor/.
const OUTPUT = /(?<=^|\/)(build|coverage|out|vendor|vendored)\//g;
// The folder that leaves a file out, or null when it is scanned.
const leftOut = (dir, f) => {
  const m = SKIP.exec(f);
  if (m) return m[2] ? f.slice(0, m.index + m[0].length) : f.slice(0, f.lastIndexOf('/') + 1) || './';
  const built = [...f.matchAll(OUTPUT)].find((o) => existsSync(join(dir, f.slice(0, o.index), 'package.json'))
    || (o.index === 0 && o[1].startsWith('vendor') && existsSync(join(dir, '.git'))));
  return built ? f.slice(0, built.index + built[0].length) : null;
};

// Component files hold script code too, but no rule reads them: they are counted so that a scan can say so.
const OTHER = /\.(vue|svelte|astro)$/;

export const listFiles = (dir, which = []) => {
  const git = (...args) => execFileSync('git', ['ls-files', '-z', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 }).split('\0');
  // A submodule's files are another repo's: it is named, not read, whatever its name ends in.
  const submodules = new Set(which.length ? [] : submodulesOf(dir));
  const tracked = git(...which).filter((f) => !submodules.has(f));
  const executable = new Set(git('-s').filter((e) => e.startsWith('100755 ')).map((e) => e.slice(e.indexOf('\t') + 1)));
  const isCode = (f) => CODE.test(f) || (!basename(f).includes('.') && (executable.has(f) || /(^|\/)bin\//.test(f)) && isProgram(join(dir, f)));
  const all = tracked.filter(isCode), other = {};
  for (const f of tracked) {
    const type = OTHER.exec(f)?.[0];
    if (type && leftOut(dir, f) === null) other[type] = (other[type] ?? 0) + 1;
  }
  const files = [], folders = new Set();
  for (const f of all) {
    const folder = leftOut(dir, f);
    if (folder === null) files.push(f);
    else folders.add(folder);
  }
  return { files, skipped: all.length - files.length, folders: [...folders].sort(), other, submodules: [...submodules] };
};

// A `.js` file does not say which it is, so one that is not a valid ES module is tried again as CommonJS.
const commonjs = { files: ['**/*.{js,jsx}', NOEXT], languageOptions: { sourceType: 'commonjs' } };
// Still not valid: the TypeScript parser also reads decorators and most Flow types in a `.js` file.
const typed = { files: ['**/*.{js,jsx}', NOEXT], languageOptions: { parser: tsParser } };
const unparsed = (r) => r.messages.some((m) => m.fatal);

// A slow regex and a check-then-use need an attacker. A program its owner runs by hand has none: it starts with
// `#!` or exports nothing, and it takes no requests. All other rules still check these files.
// ponytail: decided per file from its text, so a script that hands outside input to its own slow regex is missed;
// follow the value to the regex if that turns out to matter.
const NEEDS_ATTACKER = new Set(['secure-coding/no-redos-vulnerable-regex', 'node-security/no-toctou-vulnerability']);
const EXPORTS = /^\s*export\b|\bmodule\.exports\b|^\s*exports\./m;
const TAKES_REQUESTS = /\bcreateServer\b|\.listen\(|\b(req|request|ctx|event)\b\s*\.|\.on\(\s*['"](message|connection|request)['"]/;
const isLocalScript = (source) => (source.startsWith('#!') || !EXPORTS.test(source)) && !TAKES_REQUESTS.test(source);

// Test code runs on made-up input and holds attack strings on purpose.
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/;

// Rules that report the same mistake, best explanation of the fix first. When two of them report one line, one CWE and
// overlapping code, only the first is shown. A rule that is not listed is never merged.
const SAME_MISTAKE = [
  'mcp-sdk-security/no-command-injection-in-tool', 'node-security/no-shell-injection', 'node-security/detect-child-process',
  'mcp-sdk-security/no-code-injection-in-tool', 'node-security/detect-eval-with-expression',
  'node-security/detect-non-literal-fs-filename', 'node-security/no-arbitrary-file-access',
  'mcp-sdk-security/no-sql-injection-in-tool', ...SQL_RULES,
];
// This rule reports every piece of markup around a value, so one value can come back several times with the same words.
// ponytail: decided per line, so two separate res.send calls on one line become one finding; compare the calls if that matters.
const PER_PIECE = 'secure-coding/no-improper-sanitization';
// A command built for `sh -c` breaks both rules, under two CWE numbers. Only the second says what helps: leave out the shell.
const CHILD = 'node-security/detect-child-process', DYNAMIC = 'node-security/no-dynamic-command-string';
const cwe = (m) => /\bCWE-\d+/.exec(m.message)?.[0];
const endsBefore = (a, b) => (a.endLine ?? a.line) < b.line || ((a.endLine ?? a.line) === b.line && (a.endColumn ?? a.column + 1) <= b.column);
const overlaps = (a, b) => a.line === b.line && !endsBefore(a, b) && !endsBefore(b, a);
const samePlace = (a, b) => cwe(a) && cwe(a) === cwe(b) && overlaps(a, b);
export function mergeSame(messages) {
  const rank = (m) => SAME_MISTAKE.indexOf(m.ruleId);
  // One call inside another gives two candidates: then it is not certain which belongs to which, and all stay.
  const only = (m, rule, same = samePlace) => messages.filter((x) => x.ruleId === rule && same(m, x)).length === 1;
  const inShell = (m) => m.ruleId === CHILD && messages.some((k) => k.ruleId === DYNAMIC && overlaps(m, k) && only(m, DYNAMIC, overlaps) && only(k, CHILD, overlaps));
  const repeated = (m, i) => m.ruleId === PER_PIECE && messages.findIndex((x) => x.ruleId === m.ruleId && x.line === m.line && x.message === m.message) < i;
  return messages.filter((m, i) => !repeated(m, i) && !inShell(m) && !messages.some((k) => rank(k) >= 0 && rank(k) < rank(m) && samePlace(m, k) && only(m, k.ruleId) && only(k, m.ruleId)));
}

async function lint(cwd, overrideConfig, files) {
  const eslint = new ESLint({ cwd, overrideConfigFile: true, overrideConfig, errorOnUnmatchedPattern: false });
  const results = [], crashes = [];
  // ponytail: batches of 200, per-file retry only when a batch throws (a rule crash aborts the batch).
  for (let i = 0; i < files.length; i += 200) {
    const batch = files.slice(i, i + 200);
    try { results.push(...(await eslint.lintFiles(batch))); }
    catch {
      for (const f of batch) {
        try { results.push(...(await eslint.lintFiles([f]))); }
        catch (e) { crashes.push({ file: f, error: String(e.message).split('\n')[0] }); }
      }
    }
  }
  return { results, crashes };
}

// A `/* eslint rule: ... */` comment in the scanned repo changes which rules run. Files that hold one are linted once more
// without inline comments: only what our own rules say there can be a finding, and what a comment hid is counted.
const CONFIG_COMMENT = /\/\*\s*eslint\s/;
const place = (m) => `${m.ruleId} ${m.line}:${m.column}`;
async function withOwnRules(dir, rules, results) {
  const path = (r) => r.filePath.slice(dir.length + 1);
  const commented = results.filter((r) => !unparsed(r) && CONFIG_COMMENT.test(readFileSync(r.filePath, 'utf8')));
  if (!commented.length) return { results, crashes: [] };
  const own = await lint(dir, [...rules, { linterOptions: { noInlineConfig: true } }], commented.map(path));
  const byPath = new Map(own.results.map((r) => [r.filePath, r]));
  return {
    crashes: own.crashes,
    results: results.filter((r) => !commented.includes(r) || byPath.has(r.filePath)).map((r) => {
      const all = byPath.get(r.filePath);
      if (!all) return r;
      const shown = new Set(r.messages.map(place));
      return { ...all, messages: all.messages.filter((m) => shown.has(place(m))), suppressedMessages: all.messages.filter((m) => !shown.has(place(m))) };
    }),
  };
}

export async function scan(dir, files = listFiles(dir).files) {
  const t0 = performance.now();
  const mcpRules = mentionsMcp(dir);
  const rules = mcpRules ? config : configWithoutMcp;
  const first = await lint(dir, rules, files);
  const path = (r) => r.filePath.slice(dir.length + 1);
  const isRetry = (r) => (/\.jsx?$/.test(r.filePath) || !basename(r.filePath).includes('.')) && unparsed(r);
  const again = await lint(dir, [...rules, commonjs], first.results.filter(isRetry).map(path));
  const last = await lint(dir, [...rules, typed], again.results.filter(unparsed).map(path));
  const read = new Map(last.results.filter((r) => !unparsed(r)).map((r) => [r.filePath, r]));
  // No way parsed: keep the error of the JavaScript try that got further, the other stopped at a valid import or return.
  const stop = (r) => r.messages.find((m) => m.fatal);
  const further = (r) => {
    const before = first.results.find((f) => f.filePath === r.filePath), a = stop(before), b = stop(r);
    return b && (a.line - b.line || a.column - b.column) > 0 ? before : r;
  };
  const modules = await withOwnRules(dir, rules, first.results.filter((r) => !isRetry(r)));
  const scripts = await withOwnRules(dir, [...rules, commonjs], again.results.filter((r) => !read.has(r.filePath)).map(further));
  const typedFiles = await withOwnRules(dir, [...rules, typed], [...read.values()]);
  const results = [...modules.results, ...scripts.results, ...typedFiles.results];
  // A crash in the last try is left out: that file stays listed as not parsed.
  const crashes = [first, again, modules, scripts, typedFiles].flatMap((x) => x.crashes);
  // An inline disable naming a rule we don't load reports "Definition for rule … was not found": not a finding.
  const own = (m) => !/^Definition for rule /.test(m.message);
  const inTests = (r) => TEST_FILE.test(path(r).split('\\').join('/'));
  const reachable = (r) => (m) => !inTests(r) && (!NEEDS_ATTACKER.has(m.ruleId) || !isLocalScript(r.source ?? ''));
  const reported = (r, messages) => messages.filter((m) => m.ruleId && own(m)).filter(reachable(r));
  const toFinding = (r) => (m) => ({ file: r.filePath.slice(dir.length + 1), line: m.line, rule: m.ruleId, message: plainFinding(m.message, m.ruleId) });
  const findings = results.flatMap((r) => mergeSame(reported(r, r.messages)).map(toFinding(r)));
  // Before merging: the bench checks each rule on its own.
  const everyRule = results.flatMap((r) => reported(r, r.messages).map(toFinding(r)));
  // What an inline ESLint comment turned off: the owner's choice, so it is counted and not listed.
  const suppressed = results.reduce((n, r) => n + mergeSame(reported(r, r.suppressedMessages)).length, 0);
  const notParsed = results.flatMap((r) => r.messages.filter((m) => m.fatal && own(m))
    .map((m) => ({ file: r.filePath.slice(dir.length + 1).split('\\').join('/'), line: m.line || 1, error: m.message.replace(/^Parsing error: /, '').split('\n')[0] })));
  const byRule = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  const linted = results.length;
  // Guard: a scan that linted nothing is broken, not clean.
  if (files.length && !linted) throw new Error(`scan linted 0 of ${files.length} files in ${dir}`);
  return { linted, suppressed, ts: files.filter((f) => /\.(c|m)?tsx?$/.test(f)).length, findings, everyRule, byRule, rules: Object.fromEntries(Object.keys(byRule).map((id) => [id, aboutRule(id)])), mcpRules, parseErrors: notParsed.length, unparsed: notParsed, crashes, ms: Math.round(performance.now() - t0) };
}
