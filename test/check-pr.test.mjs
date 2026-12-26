// scripts/check-pr.mjs: every claim in a weekly fix PR body, checked against the two lockfiles and OSV.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookupAdvisories, readLockfile } from '../src/advisories.mjs';
import { prBody } from '../src/fix/body.mjs';
import { select } from '../src/fix/select.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/check-pr.mjs', import.meta.url));
// Each record covers every version below `fixed`.
const RECORDS = {
  'GHSA-test-0001': { name: 'example-parser', fixed: '2.1.4' },
  'GHSA-test-0002': { name: 'example-merge', fixed: '1.3.2' },
  'GHSA-test-0003': { name: 'example-db', fixed: '5.0.0' },
  'GHSA-test-0004': { name: 'example-merge', fixed: '2.0.0' },
};
const below = (a, b) => a.localeCompare(b, 'en', { numeric: true }) < 0;
const lock = (versions) => JSON.stringify({
  lockfileVersion: 3,
  packages: { '': {}, ...Object.fromEntries(Object.entries(versions).map(([n, version]) => [`node_modules/${n}`, { version }])) },
});
const BEFORE = { 'example-parser': '2.1.0', 'example-merge': '1.3.0', 'example-db': '4.2.0' };
const AFTER = { ...BEFORE, 'example-parser': '2.1.4', 'example-merge': '1.3.2' };

let dir, server, api, body, picked;

before(async () => {
  server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    if (req.url === '/v1/querybatch') {
      return res.end(JSON.stringify({
        results: JSON.parse(text).queries.map(({ package: p, version }) => ({
          vulns: Object.entries(RECORDS).filter(([, r]) => r.name === p.name && below(version, r.fixed)).map(([id]) => ({ id })),
        })),
      }));
    }
    const id = req.url.split('/').at(-1);
    const r = RECORDS[id];
    res.end(JSON.stringify({
      id, summary: 'test advisory', database_specific: { severity: 'HIGH' },
      affected: [{ package: { ecosystem: 'npm', name: r.name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: r.fixed }] }] }],
    }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  api = `http://127.0.0.1:${server.address().port}`;
  dir = mkdtempSync(join(tmpdir(), 'ringosec-check-'));
  writeFileSync(join(dir, 'before.json'), lock(BEFORE));
  const advisories = await lookupAdvisories(readLockfile(dir, { file: 'before.json' }).packages, api);
  // The log is hostile: nothing inside its fence is a claim.
  const log = '## Not in this PR\n- `example-parser`: cap\n| `x` | `1.0.0` → `2.0.0` | unsure | |';
  picked = select({ advisories, verdicts: [] });
  body = prBody(picked, { exit: 0, baseExit: 0, log }).body;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function check(text, versions = AFTER) {
  writeFileSync(join(dir, 'body.md'), text);
  writeFileSync(join(dir, 'after.json'), lock(versions));
  const args = [SCRIPT, ...['body.md', 'before.json', 'after.json'].map((f) => join(dir, f))];
  return new Promise((done) => {
    execFile(process.execPath, args, { env: { ...process.env, RINGOSEC_OSV_URL: api }, timeout: 30_000 },
      (error, stdout, stderr) => done({ code: error ? error.code : 0, lines: stdout.trim().split('\n'), stderr }));
  });
}

const fails = async (result, pattern) => {
  const { code, lines, stderr } = await result;
  assert.equal(code, 1, `${lines.join('\n')}\n${stderr}`);
  assert.ok(lines.some((l) => l.startsWith('false') && pattern.test(l)), lines.join('\n'));
};

test('a body made by prBody passes, and the test run is not called true', async () => {
  const { code, lines, stderr } = await check(body);
  assert.equal(code, 0, `${lines.join('\n')}\n${stderr}`);
  assert.ok(lines.every((l) => /^(true|not checked) /.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('not checked') && /test run/.test(l)));
  assert.ok(lines.some((l) => l.startsWith('true') && /example-db.*unchanged/.test(l)));
});

test('an advisory named as still open must cover the new version', async () => {
  const { lines } = await check(body);
  assert.ok(lines.includes('true GHSA-test-0004 still covers example-merge 1.3.2'), lines.join('\n'));
  await fails(check(body.replaceAll('GHSA-test-0004', 'GHSA-test-0002')), /GHSA-test-0002 still covers example-merge/);
});

test('one version changed in the table fails', async () => {
  await fails(check(body.replace('→ `2.1.4`', '→ `2.1.5`')), /example-parser.*2\.1\.5/);
});

test('an advisory that does not cover the old version fails', async () => {
  await fails(check(body.replaceAll('GHSA-test-0001', 'GHSA-test-0002')), /GHSA-test-0002.*example-parser/);
});

test('an advisory that still covers the new version fails', async () => {
  const worse = body.replaceAll('2.1.4', '2.1.3');
  await fails(check(worse, { ...AFTER, 'example-parser': '2.1.3' }), /GHSA-test-0001.*2\.1\.3/);
});

test('a left-out package that did change fails', async () => {
  await fails(check(body, { ...AFTER, 'example-db': '4.3.0' }), /example-db.*unchanged/);
});

test('a marker that names other upgrades fails', async () => {
  await fails(check(body.replace('example-parser@2.1.4', 'example-parser@2.1.3')), /marker/);
});

test('a file with no upgrade table fails', async () => {
  await fails(check('hello\n'), /table/);
});

test('a package named as also fixed must be installed as said, and no longer covered', async () => {
  const { upgrades, listed, warnings } = picked;
  const also = (now) => prBody({ upgrades, warnings, listed: listed.map((p) => (p.name === 'example-db' ? { ...p, now: [now], fixed: true } : p)) },
    { exit: 0, baseExit: 0, log: '' }).body;
  const { code, lines, stderr } = await check(also('5.0.1'), { ...AFTER, 'example-db': '5.0.1' });
  assert.equal(code, 0, `${lines.join('\n')}\n${stderr}`);
  assert.ok(lines.includes('true GHSA-test-0003 does not cover example-db 5.0.1'), lines.join('\n'));
  await fails(check(also('4.9.0'), { ...AFTER, 'example-db': '4.9.0' }), /GHSA-test-0003 does not cover example-db 4\.9\.0/);
  await fails(check(also('5.0.1')), /example-db/);
});
