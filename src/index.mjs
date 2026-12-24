// ringosec/scan: lint the checked-out repo, report findings as annotations and SARIF.
// The scan makes no network request. Code never leaves the runner.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { listFiles, scan } from './engine.mjs';
import { runFix } from './fix/action.mjs';

// The weekly fix workflow's two modes. Without RINGOSEC_MODE this is the scan.
if (process.env.RINGOSEC_MODE) {
  await runFix();
  await new Promise((done) => process.stdout.write('', done));
  process.exit();
}

const input = (name, dflt) => process.env[`INPUT_${name.toUpperCase()}`]?.trim() || dflt;
const root = process.env.GITHUB_WORKSPACE || process.cwd();
const dir = resolve(root, input('path', '.'));
const failOn = input('fail-on', 'none');
if (!['none', 'finding'].includes(failOn)) throw new Error(`fail-on must be none or finding, got ${failOn}`);

// Workflow-command escaping, per GitHub's runner (toCommandValue / toCommandProperties).
const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

const { files } = listFiles(dir);
const r = await scan(dir, files);
const findings = r.findings
  .map((f) => ({ ...f, file: relative(root, join(dir, f.file)).split('\\').join('/') }))
  .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));

for (const f of findings) console.log(`::warning file=${escProp(f.file)},line=${f.line},title=${escProp(f.rule)}::${esc(f.message)}`);

const sarifPath = join(root, 'ringosec.sarif');
writeFileSync(sarifPath, JSON.stringify({
  version: '2.1.0',
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
  runs: [{
    tool: { driver: { name: 'ringosec', informationUri: 'https://ringosec.com', rules: [...new Set(findings.map((f) => f.rule))].map((id) => ({ id })) } },
    results: findings.map((f) => ({
      ruleId: f.rule, level: 'warning', message: { text: f.message },
      locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }],
    })),
  }],
}, null, 2));
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sarif=${sarifPath}\nfindings=${findings.length}\n`);

if (r.parseErrors) console.log(`::warning title=ringosec::${r.parseErrors} file(s) could not be parsed and were not checked`);
if (r.crashes.length) console.log(`::warning title=ringosec::${r.crashes.length} file(s) crashed a rule and were not checked`);
console.log(`ringosec: ${findings.length} finding(s) in ${r.linted} file(s), ${r.ms} ms`);
if (failOn === 'finding' && findings.length) process.exit(1);
