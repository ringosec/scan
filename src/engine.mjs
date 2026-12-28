// Lint a local git repo, TS included, with the family's published security plugins.
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import { basename, join } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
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

// Findings in test files are dropped, so no rule runs there. The files are still parsed and counted.
const testFiles = {
  files: ['**/__tests__/**', '**/*.{test,spec}.{js,jsx,ts,tsx,mjs,mts,cjs,cts,mjsx,mtsx,cjsx,ctsx}'],
  rules: Object.fromEntries(config.flatMap((c) => Object.keys(c.rules ?? {})).map((id) => [id, 'off'])),
};
const CONFIG_COMMENT = /\/\*\s*eslint\s/;
const EXTRA = { commonjs, typed };

// Lints batches of files. `how` is plain data, so that a worker can be told it: { mcp, extra, ownRules }.
function linter(cwd, { mcp: withMcp, extra, ownRules }) {
  const commented = new Set();
  // Sees each file's text while ESLint has it, so that no file is read again to look for such a comment.
  const look = { create(c) { if (CONFIG_COMMENT.test(c.sourceCode.text)) commented.add(c.filename); return {}; } };
  const eslint = new ESLint({ cwd, overrideConfigFile: true, errorOnUnmatchedPattern: false, overrideConfig: [
    ...(withMcp ? config : configWithoutMcp),
    ...(extra ? [EXTRA[extra]] : []),
    { plugins: { ringosec: { rules: { look } } }, rules: { 'ringosec/look': 'error' } },
    testFiles,
    ...(ownRules ? [{ linterOptions: { noInlineConfig: true } }] : []),
  ] });
  return async (batch) => {
    const results = [], crashes = [];
    try { results.push(...(await eslint.lintFiles(batch))); }
    catch {
      // A rule crash aborts the batch: only then file by file.
      for (const f of batch) {
        try { results.push(...(await eslint.lintFiles([f]))); }
        catch (e) { crashes.push({ file: f, error: String(e.message).split('\n')[0] }); }
      }
    }
    return { results: results.map((r) => ({ ...r, commented: commented.has(r.filePath) })), crashes };
  };
}

const BATCH = 50;
// A worker loads ESLint again (about a second and 1 GB at most), so it has to have enough files to be worth it.
// Free memory counts, not all of it: a runner that runs out kills the scan. In a container the first
// number is what its own limit leaves, the second what the machine has left.
export const workersFor = (files, cores = availableParallelism(), memory = Math.min(process.availableMemory(), freemem())) =>
  Math.max(1, Math.min(cores, 8, Math.floor(files / BATCH), Math.floor(memory / 2 ** 30 / 1.5)));

async function lint(cwd, how, files, workers) {
  const batches = Array.from({ length: Math.ceil(files.length / BATCH) }, (_, i) => files.slice(i * BATCH, (i + 1) * BATCH));
  const done = [];
  if (workers >= 2 && batches.length >= 2) {
    let next = 0, stopped;
    // This file is the worker too, also inside the bundle: see the end.
    await Promise.all(Array.from({ length: Math.min(workers, batches.length) }, () => new Promise((resolve) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { ringosecLint: { cwd, how } } });
      let at, finished = false;
      const give = () => {
        if (next === batches.length) { finished = true; return resolve(worker.terminate()); }
        at = next++;
        worker.postMessage(batches[at]);
      };
      worker.on('message', (result) => { done[at] = result; give(); });
      // A thread that stops leaves its batch without a result: this thread does it below.
      worker.on('error', (e) => { stopped ??= String(e?.message ?? e).split('\n')[0]; resolve(); });
      worker.on('exit', (code) => { if (!finished) stopped ??= `code ${code}`; resolve(); });
      give();
    })));
    const left = batches.filter((_, i) => !done[i]).flat().length;
    // On stderr: the command line can print JSON on stdout.
    if (left) console.error(`ringosec: a scan thread stopped (${stopped}), so ${left} files were checked without it`);
  }
  // One thread, or what the others left. An error here fails the scan: files that were not checked are never called clean.
  let run;
  for (const [i, batch] of batches.entries()) done[i] ??= await (run ??= linter(cwd, how))(batch);
  return { results: done.flatMap((d) => d.results), crashes: done.flatMap((d) => d.crashes) };
}

// A `/* eslint rule: ... */` comment in the scanned repo changes which rules run. Files that hold one are linted once more
// without inline comments: only what our own rules say there can be a finding, and what a comment hid is counted.
const place = (m) => `${m.ruleId} ${m.line}:${m.column}`;
async function withOwnRules(dir, how, results, workers) {
  const path = (r) => r.filePath.slice(dir.length + 1);
  const commented = results.filter((r) => !unparsed(r) && r.commented);
  if (!commented.length) return { results, crashes: [] };
  const own = await lint(dir, { ...how, ownRules: true }, commented.map(path), workers);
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

export async function scan(dir, files = listFiles(dir).files, workers = workersFor(files.length)) {
  const t0 = performance.now();
  const mcpRules = mentionsMcp(dir);
  const how = { mcp: mcpRules }, script = { ...how, extra: 'commonjs' }, ts = { ...how, extra: 'typed' };
  const first = await lint(dir, how, files, workers);
  const path = (r) => r.filePath.slice(dir.length + 1);
  const isRetry = (r) => (/\.jsx?$/.test(r.filePath) || !basename(r.filePath).includes('.')) && unparsed(r);
  const again = await lint(dir, script, first.results.filter(isRetry).map(path), workers);
  const last = await lint(dir, ts, again.results.filter(unparsed).map(path), workers);
  const read = new Map(last.results.filter((r) => !unparsed(r)).map((r) => [r.filePath, r]));
  // No way parsed: keep the error of the JavaScript try that got further, the other stopped at a valid import or return.
  const stop = (r) => r.messages.find((m) => m.fatal);
  const further = (r) => {
    const before = first.results.find((f) => f.filePath === r.filePath), a = stop(before), b = stop(r);
    return b && (a.line - b.line || a.column - b.column) > 0 ? before : r;
  };
  const modules = await withOwnRules(dir, how, first.results.filter((r) => !isRetry(r)), workers);
  const scripts = await withOwnRules(dir, script, again.results.filter((r) => !read.has(r.filePath)).map(further), workers);
  const typedFiles = await withOwnRules(dir, ts, [...read.values()], workers);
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

// As a worker: lint what the main thread sends until it ends this thread. Never go on to the program that imports this file.
if (!isMainThread && workerData?.ringosecLint) {
  const { cwd, how } = workerData.ringosecLint;
  const run = linter(cwd, how);
  parentPort.on('message', async (batch) => parentPort.postMessage(await run(batch)));
  await new Promise(() => {});
}
