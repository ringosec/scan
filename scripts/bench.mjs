// Runs the real code scan over bench/cases and compares each rule with bench/expected.json.
// A case counts only for the rule whose folder it is in: cases/<plugin>/<rule>/{vuln,safe}-N.js.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, scan } from '../src/engine.mjs';

const root = join(import.meta.dirname, '..');
const expected = JSON.parse(readFileSync(join(root, 'bench/expected.json'), 'utf8'));

const severity = Object.assign({}, ...config.map((c) => c.rules));
const on = Object.keys(severity).filter((rule) => !['off', 0].includes([severity[rule]].flat()[0]));

// Every case is linted, tracked by git yet or not, so the list is read from disk and not from listFiles().
const dir = join(root, 'bench/cases');
const files = readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => f.split('\\').join('/'));
// One thread: the bench tests change a rule in this process, and a worker would load the unchanged one.
const result = await scan(dir, files, 1);

const failures = [];
const fail = (what, why) => failures.push(`FAIL ${what}: ${why}`);
if (result.linted !== files.length || result.parseErrors || result.crashes.length) {
  fail('bench', `${files.length - result.linted} case(s) not linted, ${result.parseErrors} not parsed, ${result.crashes.length} crashed a rule`);
}

const flagged = new Set(result.everyRule.map((f) => `${f.file} ${f.rule}`));
const rules = [...new Set([...on, ...Object.keys(expected), ...files.map((f) => f.slice(0, f.lastIndexOf('/')))])].sort();
for (const rule of rules) {
  const cases = files.filter((f) => f.startsWith(`${rule}/`)).sort();
  const vulnerable = cases.filter((f) => f.startsWith(`${rule}/vuln-`));
  const safe = cases.filter((f) => f.startsWith(`${rule}/safe-`));
  const name = (f) => f.slice(rule.length + 1);
  const hit = (f) => flagged.has(`${f} ${rule}`);
  const now = { found: vulnerable.filter(hit).length, missed: vulnerable.filter((f) => !hit(f)).map(name), false: safe.filter(hit).map(name) };
  const list = (names) => names.join(' ') || '0';
  const line = `found ${now.found}, missed: ${list(now.missed)}, false: ${list(now.false)}`;
  console.log(`${rule}: ${line}`);
  if (!on.includes(rule)) fail(rule, `not on by default, but has cases or a count (${line})`);
  else if (vulnerable.length < 3 || safe.length < 3) fail(rule, 'fewer than 3 vulnerable and 3 safe cases');
  else if (JSON.stringify(now) !== JSON.stringify(expected[rule])) {
    fail(rule, `${line}; expected.json has ${JSON.stringify(expected[rule])}, now ${JSON.stringify(now)}`);
  }
}

for (const failure of failures) console.log(failure);
console.log(`bench: ${on.length} rules, ${files.length} cases, ${failures.length} failure(s), ${result.ms} ms`);
process.exitCode = failures.length ? 1 : 0;
