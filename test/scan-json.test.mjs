// `ringosec scan --json` against its written schema, with a local OSV stub. Never the live API.
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

// ajv 6 (draft-07) is already installed for eslint: resolved from there, not a dependency of ours.
const Ajv = createRequire(createRequire(import.meta.url).resolve('eslint'))('ajv');

// Only add lines; a removed or retyped field needs schemaVersion 2 and a new schema file.
const V1 = `
schemaVersion: integer
code: object
code.ran: boolean
code.error: string
code.files: integer
code.skipped: integer
code.mcpRules: boolean
code.parseErrors: integer
code.unparsed: array
code.unparsed[].file: string
code.unparsed[].line: integer
code.unparsed[].error: string
code.crashes: array
code.crashes[].file: string
code.crashes[].error: string
code.findings: array
code.findings[].file: string
code.findings[].line: integer
code.findings[].rule: string
code.findings[].message: string
dependencies: object
dependencies.ran: boolean
dependencies.error: string
dependencies.checked: integer
dependencies.skipped: object
dependencies.skipped.workspace: integer
dependencies.skipped.git: integer
dependencies.skipped.file: integer
dependencies.skipped.noVersion: integer
dependencies.advisories: array
dependencies.advisories[].package: string
dependencies.advisories[].version: string
dependencies.advisories[].id: string
dependencies.advisories[].severity: string
dependencies.advisories[].fixed: string|null
dependencies.advisories[].relation: string
dependencies.advisories[].summary: string
`.trim().split('\n');

const made = [];
const folder = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-json-'));
  made.push(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
};

let server, outputs, schema;
before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: [{ vulns: [{ id: 'GHSA-fix' }, { id: 'GHSA-nofix' }] }] }));
    const id = req.url.split('/').pop();
    const events = [{ introduced: '0' }, ...(id === 'GHSA-fix' ? [{ fixed: '2.0.0' }] : [])];
    res.end(JSON.stringify({ id, summary: 'bad', affected: [{ package: { ecosystem: 'npm', name: 'dep' }, ranges: [{ type: 'SEMVER', events }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  const full = folder({
    'finding.js': 'export const run = (input) => eval(input);\n',
    'unreadable.js': 'export const a = 1;\n',
    'broken.js': 'const = ;\n',
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/dep': { version: '1.0.0' } } }),
  });
  execFileSync('git', ['init', '-q'], { cwd: full });
  execFileSync('git', ['add', '-A'], { cwd: full });
  chmodSync(join(full, 'unreadable.js'), 0); // gives a real entry in code.crashes

  const env = { ...process.env, RINGOSEC_OSV_URL: `http://127.0.0.1:${server.address().port}` };
  const scan = (dir) => new Promise((done, fail) => execFile('node', [resolve('src/cli.mjs'), 'scan', dir, '--json'], { env, timeout: 60_000 },
    (err, stdout, stderr) => { try { done(JSON.parse(stdout)); } catch { fail(new Error(stderr || err?.message)); } }));
  outputs = [await scan(full), await scan(folder({}))];
  schema = JSON.parse(readFileSync(`schema/scan-v${outputs[0].schemaVersion}.json`, 'utf8'));
});
after(() => {
  server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

// Every required field the schema describes, as "path: type".
const described = (node, at = '') => (node.oneOf ?? [node]).flatMap(({ properties = {}, required = [] }) =>
  Object.entries(properties).filter(([key]) => required.includes(key)).flatMap(([key, sub]) => [
    `${at}${key}: ${[sub.type].flat().join('|')}`,
    ...described(sub, `${at}${key}.`),
    ...(sub.items ? described(sub.items, `${at}${key}[].`) : []),
  ]));

// Every field of a real output, as the keys that lead to it.
const fields = (value, at = []) => (value === null || typeof value !== 'object' ? [] :
  Object.entries(value).flatMap(([key, v]) => [...(Array.isArray(value) ? [] : [[...at, key]]), ...fields(v, [...at, key])]));

test('both real outputs match the schema', () => {
  const [full, none] = outputs;
  assert.deepEqual([full.code.ran, full.dependencies.ran, none.code.ran, none.dependencies.ran], [true, true, false, false]);
  assert.ok(full.code.findings.length && full.code.crashes.length);
  assert.deepEqual(full.dependencies.advisories.map((a) => a.fixed), ['2.0.0', null]);
  const validate = new Ajv().compile(schema);
  for (const out of outputs) assert.ok(validate(out), JSON.stringify(validate.errors));
});

test('every field in the output is in the schema', () => {
  const known = new Set(described(schema).map((line) => line.split(':')[0]));
  for (const path of outputs.flatMap((out) => fields(out))) {
    const name = path.join('.').replace(/\.\d+/g, '[]');
    assert.ok(known.has(name), `${name} is not in the schema`);
  }
});

test('removing or retyping any field of the output fails validation', () => {
  const validate = new Ajv().compile(schema);
  const wrong = (v) => (typeof v === 'string' || v === null ? 0 : Array.isArray(v) ? {} : 'wrong');
  for (const out of outputs) {
    for (const path of fields(out)) {
      for (const change of ['remove', 'retype']) {
        const copy = structuredClone(out);
        const parent = path.slice(0, -1).reduce((node, key) => node[key], copy);
        const key = path.at(-1);
        if (change === 'remove') delete parent[key];
        else parent[key] = wrong(parent[key]);
        assert.ok(!validate(copy), `${change} ${path.join('.')} still validates`);
      }
    }
  }
});

test('no version 1 field is removed from the schema or retyped', () => {
  const now = new Set(described(schema));
  assert.deepEqual(V1.filter((line) => !now.has(line)), []);
});
