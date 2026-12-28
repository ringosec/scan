// `ringosec scan --sarif <file>`, with a local OSV stub. Never the live API.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { aboutRule } from '../src/engine.mjs';
import { toSarif } from '../src/sarif.mjs';

const VULNS = {
  dep: { id: 'GHSA-fix', summary: 'bad [click](https://evil.example)\u001b[31m', database_specific: { severity: 'HIGH' }, fixed: '2.0.0' },
  '@s/real': { id: 'GHSA-nofix', summary: 'worse', database_specific: { severity: 'LOW' } },
};
const NPM = `${JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { dependencies: { dep: '1.0.0' } },
    'node_modules/dep': { version: '1.0.0' },
    'node_modules/alias': { name: '@s/real', version: '3.0.0' },
  },
}, null, 2)}\n`;
const PNPM = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      dep:
        specifier: 1.0.0
        version: 1.0.0

packages:

  '@s/real@3.0.0':
    resolution: {integrity: sha512-a}

  dep@1.0.0:
    resolution: {integrity: sha512-b}

snapshots:

  '@s/real@3.0.0': {}

  dep@1.0.0: {}
`;

let server, down = false;
const made = [];
before(async () => {
  server = createServer(async (req, res) => {
    if (down) return req.resume().on('end', () => res.writeHead(400).end());
    if (req.url === '/v1/querybatch') {
      let body = '';
      for await (const chunk of req) body += chunk;
      return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => (VULNS[q.package.name] ? { vulns: [{ id: VULNS[q.package.name].id }] } : {})) }));
    }
    const [name, { fixed, ...vuln }] = Object.entries(VULNS).find(([, v]) => req.url.endsWith(v.id));
    res.end(JSON.stringify({ ...vuln, affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, ...(fixed ? [{ fixed }] : [])] }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});
after(() => {
  server.close();
  server.closeAllConnections();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

// A git repo with a planted finding and lockfile in `sub`, scanned with --sarif.
async function run(files, sub = '.', extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sarif-'));
  made.push(root);
  const dir = join(root, sub);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  const file = join(root, 'out.sarif');
  const env = { ...process.env, ...extra, RINGOSEC_OSV_URL: `http://127.0.0.1:${server.address().port}` };
  const r = await new Promise((done) => execFile('node', [resolve('src/cli.mjs'), 'scan', dir, '--sarif', file], { env, timeout: 60_000 },
    (err, stdout, stderr) => done({ code: err ? err.code : 0, stdout, stderr })));
  return { ...r, sarif: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null };
}
const CODE = { 'a b#.js': '\nexport const run = (input) => eval(input);\n' };
// Three tests read this one scan: a scan is the slow part.
let shared;
const npmScan = () => (shared ??= run({ ...CODE, 'package-lock.json': NPM }));
const at = (r) => [r.locations[0].physicalLocation.artifactLocation.uri, r.locations[0].physicalLocation.region.startLine];
const lineOf = (text, needle) => text.split('\n').findIndex((l) => l.includes(needle)) + 1;

test('the code finding and both advisories are in one file, on the right lines', async () => {
  const { code, sarif, stdout } = await npmScan();
  assert.equal(code, 1, stdout);
  const { results } = sarif.runs[0];
  const byRule = (id) => results.filter((r) => r.ruleId === id);
  assert.ok(results.some((r) => !r.ruleId.startsWith('GHSA') && at(r).join() === 'a%20b%23.js,2'), JSON.stringify(results));
  assert.deepEqual(byRule('GHSA-fix').map(at), [['package-lock.json', lineOf(NPM, '"node_modules/dep"')]]);
  assert.deepEqual(byRule('GHSA-nofix').map(at), [['package-lock.json', lineOf(NPM, '"node_modules/alias"')]]);
  assert.match(byRule('GHSA-fix')[0].message.text, /dep@1\.0\.0.*fixed in 2\.0\.0/i);
  assert.match(byRule('GHSA-nofix')[0].message.text, /@s\/real@3\.0\.0.*no fixed version/i);
});

test('the file has the shape GitHub code scanning documents', async () => {
  const { sarif } = await npmScan();
  assert.equal(sarif.version, '2.1.0');
  assert.match(sarif.$schema, /sarif-2\.1\.0\.json$/);
  const { tool, results } = sarif.runs[0];
  assert.equal(tool.driver.name, 'ringosec');
  const rules = new Map(tool.driver.rules.map((r) => [r.id, r]));
  assert.equal(rules.size, tool.driver.rules.length, 'a rule is listed twice');
  for (const r of results) {
    assert.ok(rules.has(r.ruleId) && r.message.text && at(r)[1] >= 1);
    assert.ok(['error', 'warning', 'note'].includes(r.level));
  }
  // GitHub reads the severity from a string score, and only on rules tagged "security".
  assert.deepEqual(rules.get('GHSA-fix').properties, { tags: ['security'], 'security-severity': '8.0' });
  assert.deepEqual(rules.get('GHSA-nofix').properties, { tags: ['security'], 'security-severity': '2.0' });
});

test('a code rule has a description, a security tag, its CWE and its own score', async () => {
  const { sarif } = await npmScan();
  const { rules } = sarif.runs[0].tool.driver;
  const rule = rules.find((r) => r.id === 'node-security/detect-eval-with-expression');
  assert.ok(rule, JSON.stringify(rules));
  assert.ok(rule.shortDescription?.text && rule.help.text.includes(rule.helpUri));
  assert.deepEqual(rule.properties, { tags: ['security', 'external/cwe/cwe-095'], 'security-severity': '9.8' });
});

test('a code rule without one score of its own gets none', () => {
  const id = 'secure-coding/no-graphql-injection';
  const [rule] = JSON.parse(toSarif([], { [id]: aboutRule(id) })).runs[0].tool.driver.rules;
  assert.deepEqual(rule.properties, { tags: ['security', 'external/cwe/cwe-089'] });
  // This rule names its score only in its messages.
  assert.equal(aboutRule('secure-coding/no-redos-vulnerable-regex').cvss, 7.5);
});

test('text from OSV cannot add a link or control characters', async () => {
  const { sarif } = await npmScan();
  const text = sarif.runs[0].results.find((r) => r.ruleId === 'GHSA-fix').message.text;
  assert.ok(text.includes('\\[click\\](https://evil.example)'), text);
  assert.doesNotMatch(JSON.stringify(sarif), /\\u00[01]/);
});

test('pnpm-lock.yaml: each advisory is on its package line', async () => {
  const { sarif } = await run({ ...CODE, 'pnpm-lock.yaml': PNPM });
  const deps = sarif.runs[0].results.filter((r) => r.ruleId.startsWith('GHSA')).map(at);
  assert.deepEqual(deps, [['pnpm-lock.yaml', lineOf(PNPM, '  dep@1.0.0:')], ['pnpm-lock.yaml', lineOf(PNPM, "'@s/real@3.0.0':")]]);
});

test('scanning a subfolder writes paths from the repository root', async () => {
  const { sarif } = await run({ ...CODE, 'package-lock.json': NPM }, 'packages/x');
  assert.deepEqual([...new Set(sarif.runs[0].results.map((r) => at(r)[0]))].sort(), ['packages/x/a%20b%23.js', 'packages/x/package-lock.json']);
});

// An upload without advisories would close every open dependency alert.
test('no file is written when a check did not run', async () => {
  down = true;
  const { code, sarif, stderr } = await run({ ...CODE, 'package-lock.json': NPM });
  down = false;
  assert.equal(code, 2);
  assert.equal(sarif, null);
  assert.match(stderr, /not written/);
});

// The same for a file that a rule crashed on: its code alerts would close. No known input crashes a rule, so make one.
test('no file is written when a file crashed a rule', async () => {
  const boom = `const l = String.prototype.toLowerCase;
String.prototype.toLowerCase = function () { if (String(this) === 'boomPassword') throw new Error('boom'); return l.call(this); };`;
  const { code, sarif, stderr } = await run({ ...CODE, 'crash.js': 'const boomPassword = 1;\nexport default boomPassword;\n', 'package-lock.json': NPM }, '.',
    { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(boom)}` });
  assert.equal(code, 2, stderr);
  assert.equal(sarif, null);
  assert.match(stderr, /not written/);
});

const YARN = {
  'Yarn 1': `# yarn lockfile v1


"@s/real@^3.0.0", "@s/real@~3.0.0":
  version "3.0.0"
  resolved "https://registry.yarnpkg.com/@s/real/-/real-3.0.0.tgz#a"

"mm@npm:dep@^1.0.0":
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/dep/-/dep-1.0.0.tgz#b"
`,
  'Yarn 4': `__metadata:
  version: 8

"@s/real@npm:^3.0.0, @s/real@npm:~3.0.0":
  version: 3.0.0
  resolution: "@s/real@npm:3.0.0"
  languageName: node

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    "@s/real": "npm:^3.0.0"
    dep: "patch:dep@npm%3A^1.0.0#./fix.patch"
  languageName: unknown

"dep@patch:dep@npm%3A^1.0.0#./fix.patch":
  version: 1.0.0
  resolution: "dep@patch:dep@npm%3A1.0.0#./fix.patch::version=1.0.0&hash=a"
  languageName: node
`,
};
for (const [name, lock] of Object.entries(YARN)) {
  test(`yarn.lock, ${name}: each advisory is on its package line`, async () => {
    const pkg = JSON.stringify({ name: 'app', dependencies: { mm: 'npm:dep@^1.0.0', '@s/real': '^3.0.0' } });
    const { sarif, stderr } = await run({ ...CODE, 'package.json': pkg, 'yarn.lock': lock });
    assert.ok(sarif, stderr);
    const deps = sarif.runs[0].results.filter((r) => r.ruleId.startsWith('GHSA')).map(at).sort((a, b) => a[1] - b[1]);
    const line = (start) => lock.split('\n').findIndex((l) => l.startsWith(start)) + 1;
    assert.deepEqual(deps, [['yarn.lock', line('"@s/real@')], ['yarn.lock', line(name === 'Yarn 1' ? '"mm@' : '"dep@')]]);
  });
}
