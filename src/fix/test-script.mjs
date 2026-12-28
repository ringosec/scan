// Does a package.json script prove anything? One copy of the rules, for init.mjs and try/try.sh. No imports:
// try.sh loads this file as it is, before any package runs.

// A script of only echo, true, : or exit 0 tests nothing, and nothing runs after `exit 0`. Anything else, a pipe or $(...) included, may be a real one.
const NOTHING = /^\s*(?:exit 0\s*(?:&&|;)|(?:(?:echo(?:[ \t]+(?:"[^"`$\\]*"|'[^']*'|[^\s"'`$\\&|;<>()]+))*|true|:|exit 0)[ \t]*(?:&&|;|$)\s*)+$)/;

// A script that ends by throwing the result away passes with every test broken: `|| true` and its like, `; exit 0`,
// `|| echo` with plain text. The part before has its quotes paired and no comment, so the end is outside both. In
// doubt it is a real script, as with an earlier `exit 1` or `set -e`, which does end it when a test fails.
const MASKED = /^(?![^]*\b(?:exit [^0]|set -))(?:[^"'\\#]|\\[^]|"(?:[^"\\]|\\[^])*"|'[^']*')*?(?:(?:\|\||;)\s*(?:true|:|exit 0|\(\s*(?:true|:|exit 0)\s*\)|\{\s+(?:true|:|exit 0)\s*;\s*\}|node -e 0)|\|\|\s*echo(?:[ \t]+(?:"[^"`$\\]*"|'[^']*'|[^\s"'`$\\&|;<>()#]+))*)\s*(?:;\s*)?$/;
// Also when one pair of brackets holds the whole script. `jest && (lint || true)` still fails with jest.
const masked = (script) => MASKED.test(script.replace(/^\s*\(([^()]*)\)\s*(?:;\s*)?$/, '$1'));

// Watch mode never ends, also with CI set. Only a tool started directly, in the foreground, with the flag on: `node
// build.js --watch` passes the flag to a script of its own, and a wrong match would stop a setup that works.
// Mocha 12 and Vitest 5 hang (measured); `ava --watch` and `vitest --ui` end by themselves in CI, so they are not here.
const WATCHING = /(?:^|&&|;)\s*(?:\w+=[^\s"'&|;]*\s+)*(?:npx\s+)?(?:(?:node(?:\s+-[^\s"'&|;]+)*|jest(?:\s+[^\s"'&|;]+)*)\s+--watch(?:All)?(?:=true)?|mocha(?:\s+[^\s"'&|;]+)*\s+--watch(?:=true)?|vitest(?![^&|;]*\s(?:run|--run|list|related|bench|init)(?:\s|=|$))(?:\s+(?:watch|dev)|(?:\s+[^\s"'&|;]+)*\s+--watch(?:=true)?))(?=\s|$|;|&&)(?![^&|;]*(?:=false|&(?!&)))/;

// Tests for changed files only: on the base commit nothing changed, so it passes without running any. Only when that is the
// whole script: one that also runs something else, or is in doubt, is a real one.
export const CHANGED = /^\s*(?:\w+=[^\s"'&|;#]+\s+)*(?:npx\s+)?(?:jest(?:\s+[^\s"'&|;#]+)*\s+(?:-o|--onlyChanged(?:=true)?|--changedSince(?:=[^\s"'&|;#]+)?)(?!\s+false)|nx\s+affected(?!(?:\s+[^\s"'&|;#]+)*\s+--all(?![\w-]))|turbo(?:\s+[^\s"'&|;#]+)*\s+--affected(?:=true)?(?=\s|$)|lerna\s+run(?:\s+[^\s"'&|;#]+)*\s+--since(?:=[^\s"'&|;#]+)?(?=\s|$)|vitest(?=(?:\s+[^\s"'&|;#]+)*\s+(?:run|--run)(?:\s|$))(?:\s+[^\s"'&|;#]+)*\s+--changed(?:=(?!false)[^\s"'&|;#]+)?)(?:\s+[^\s"'&|;#]+)*\s*$/;

// A pipe and `;` end with the exit code of the last command: a test runner that fails before one is not seen. Only runners
// and last commands we know: `| tap-spec` and `; node check.js` may well report the failure. Not with $ or `set -`, which can keep it.
const WORDS = String.raw`(?:[ \t]+(?:"[^"\`$\\]*"|'[^']*'|\d?>&\d|[^\s"'\`$\\&|;<>()#]+))*`;
const HIDING = new RegExp(String.raw`^(?![^]*(?:\$|\bset -))(?:[^"'\`\\#|;()]*?&&)?\s*(?:\w+=[^\s"'&|;#]+\s+)*(?:npx\s+)?(?:node(?:[ \t]+-[^\s"'&|;]+)*[ \t]+--test|(?:jest|vitest|mocha|ava|tap)(?=[\s|;]))${WORDS}\s*(?:\|\s*(?:tee|cat|grep|sed|head|tail|sort|pino-pretty)|;\s*(?:echo|cat|cp|mv|rm|rimraf|eslint|prettier|standard|tsc|docker|docker-compose|pkill))(?=\s|$)${WORDS}\s*;?\s*$`);

export const provesNothing = (script) => NOTHING.test(script) || WATCHING.test(script) || masked(script) || CHANGED.test(script) || HIDING.test(script);
export const usable = (script) => !!script && typeof script === 'string' && !provesNothing(script);

const extra = (scripts, name) => scripts[`pre${name}`] || scripts[`post${name}`];
const RUN = /^\s*npm run (?:(?:-s|--silent) )?([\w:.-]+)\s*$/;
// The script `npm test` comes down to: its own, or the one it names when it is only one `npm run`. One step, in doubt its own.
function testName(scripts) {
  const name = RUN.exec(scripts?.test)?.[1];
  return name && typeof scripts[name] === 'string' && !extra(scripts, 'test') && !extra(scripts, name) ? name : 'test';
}

// Why `npm test` proves nothing: watch, changed, passes, hidden or none; '' for a real one. And one of five fixed names to use
// instead, its own tests first. Never text from package.json, which is untrusted. Throws on a test script that is no text.
export function testScript(scripts) {
  const test = scripts?.[testName(scripts)];
  let why = 'none';
  if (test && WATCHING.test(test)) why = 'watch';
  else if (test && CHANGED.test(test)) why = 'changed';
  else if (test && masked(test) && !NOTHING.test(test)) why = 'passes'; // one that runs nothing has its own reason
  else if (test && HIDING.test(test)) why = 'hidden';
  else if (test && !test.includes('no test specified') && (scripts.pretest || scripts.posttest || !NOTHING.test(test))) why = '';
  return { why, other: ['test:unit', 'test:ci', 'build', 'typecheck', 'check'].find((name) => usable(scripts?.[name])) };
}

// Linters and type checks, by name: they never run the project. Plain words and quoted text only, so nothing else hides in one.
// Plain NAME=value words may come first, but not NODE_OPTIONS, which can load a file of the project.
const LINTER = /^\s*(?:(?:npx[ \t]+)?cross-env[ \t]+)?(?:(?!NODE_OPTIONS=)\w+=[\w.,:\/@%+-]*[ \t]+)*(?:npx[ \t]+)?(?:(?:eslint|standard|xo|biome[ \t]+(?:check|lint))|prettier(?=[^]*[ \t](?:--check|-c)(?:[ \t]|$))(?![^]*[ \t](?:--write|-w)(?:[ \t]|$))|tsc(?=[^]*[ \t]--noEmit(?:[ \t]+(?!false)|$)))(?:[ \t]+(?:"[^"`$\\]*"|'[^']*'|[^\s"'`$\\&|;<>()#]+))*\s*$/;

// Is `npm test` only linters, joined by &&, each one directly or one `npm run` away? In doubt it is a real test script.
export function lintOnly(scripts) {
  const linters = (script) => typeof script === 'string' && script.split('&&').every((part) => LINTER.test(part));
  const named = (name) => !!name && !extra(scripts, name) && linters(scripts[name]);
  return typeof scripts?.test === 'string' && !extra(scripts, 'test') && scripts.test.split('&&').every((part) => LINTER.test(part) || named(RUN.exec(part)?.[1]));
}

// A runner started directly with a flag that rewrites its snapshots: a changed snapshot then passes, other failing tests still
// fail. Measured with Vitest 4 and Node 24, CI set; `false` rewrites them too. No quotes, pipes or comments before the flag: in doubt it is a normal script.
const START = String.raw`^(?:[^"'\`\\#|()]*?(?:&&|;))?\s*(?:\w+=[^\s"'&|;#]+\s+)*(?:npx\s+)?`;
const REWRITES = new RegExp(String.raw`${START}(?:vitest(?:\s+[^\s"'&|;#]+)*\s+(?:-u(?!\s+(?:none|new)(?![\w-]))|--update(?:=true|=false|=all)?(?!\s+(?:none|new)(?![\w-])))|node(?=(?:\s+-[^\s"'&|;]+)*\s+--test(?:\s|$))(?:\s+-[^\s"'&|;]+)*\s+--test-update-snapshots)(?=\s|$|;|&&)`);
const MARKED = new RegExp(String.raw`${START}node(?=(?:\s+-[^\s"'&|;]+)*\s+--test(?:\s|$))(?:\s+-[^\s"'&|;]+)*\s+--test-only(?=\s|$|;|&&)`);

const runs = (rule, scripts) => typeof scripts?.test === 'string' && !testScript(scripts).why && rule.test(scripts.test);
export const rewritesSnapshots = (scripts) => runs(REWRITES, scripts);
export const onlyMarked = (scripts) => runs(MARKED, scripts);
