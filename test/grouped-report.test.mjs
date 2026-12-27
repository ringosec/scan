// The text report groups advisories by package version, worst first. JSON and SARIF keep one entry per advisory.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { compare } from '../src/advisories.mjs';

const CLI = resolve('src/cli.mjs');
// id: [package, severity, ...ranges]
const VULNS = {
  'A-low': ['multi', 'LOW', ['0', '1.2.0']],
  'A-high': ['multi', 'HIGH', ['0', '1.10.0']],
  'A-mod': ['multi', 'MODERATE', ['0', '1.9.0']],
  'B-1': ['branchy', 'HIGH', ['0', '1.2.0'], ['2.0.0', '2.3.0']],
  'B-2': ['branchy', 'HIGH', ['0', '2.1.0']],
  'C-fix': ['part', 'LOW', ['0', '3.0.0']],
  'C-none': ['part', 'CRITICAL', ['0']],
  'D-1': ['none', 'LOW', ['0']],
  'D-2': ['none', 'LOW', ['0']],
  'E-1': ['single', 'MODERATE', ['0', '1.0.1']],
};
let server, url, dir;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/querybatch') {
      return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: Object.keys(VULNS).filter((id) => VULNS[id][0] === q.package.name && VULNS[id].slice(2).some(([from, to]) => compare(q.version, from) >= 0 && (!to || compare(q.version, to) < 0))).map((id) => ({ id })) })) }));
    }
    const id = req.url.split('/').pop();
    const [name, severity, ...ranges] = VULNS[id];
    res.end(JSON.stringify({ id, summary: `about ${id}`, database_specific: { severity }, affected: [{ package: { ecosystem: 'npm', name }, ranges: ranges.map(([introduced, fixed]) => ({ type: 'SEMVER', events: [{ introduced }, ...(fixed ? [{ fixed }] : [])] })) }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  dir = mkdtempSync(join(tmpdir(), 'grouped-'));
  const packages = { '': { dependencies: { multi: '1' } }, 'node_modules/part/node_modules/multi': { version: '1.1.0' } };
  for (const n of ['multi', 'branchy', 'part', 'none', 'single']) packages[`node_modules/${n}`] = { version: '1.0.0' };
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
const scan = (...args) => new Promise((done) => execFile('node', [CLI, 'scan', dir, ...args],
  { env: { ...process.env, RINGOSEC_OSV_URL: url }, timeout: 60_000 },
  (err, stdout) => done({ code: err ? err.code : 0, stdout })));

test('one line per package version, worst first, with the version that fixes them all', async () => {
  const { code, stdout } = await scan();
  assert.equal(code, 1, stdout);
  const lines = stdout.split('\n');
  const at = lines.findIndex((l) => l.startsWith('Dependencies: '));
  assert.deepEqual(lines.slice(at, at + 8), [
    'Dependencies: 13 advisories in 6 package versions',
    '  CRITICAL  part@1.0.0  2 advisories  fixed in 3.0.0 major (1 of 2; no fixed version for the rest)  transitive',
    // 2.1.0 fixes B-2 but is inside the second range of B-1
    '  HIGH      branchy@1.0.0  2 advisories  fixed in 2.3.0 major  transitive',
    '  HIGH      multi@1.0.0  3 advisories  fixed in 1.10.0  direct',
    '  HIGH      multi@1.1.0  3 advisories  fixed in 1.10.0  transitive',
    '  MODERATE  single@1.0.0  E-1  fixed in 1.0.1  transitive  about E-1',
    '  LOW       none@1.0.0  2 advisories  no fixed version  transitive',
    '  To see each advisory, run the scan with --json.',
  ]);
});

test('--json and --sarif keep one entry per advisory', async () => {
  const { stdout } = await scan('--json');
  const { advisories, ...rest } = JSON.parse(stdout).dependencies;
  assert.deepEqual(Object.keys(rest), ['ran', 'checked', 'skipped']);
  assert.equal(advisories.length, 13);
  for (const a of advisories) assert.deepEqual(Object.keys(a), ['package', 'version', 'id', 'severity', 'fixed', 'relation', 'summary']);
  assert.equal(advisories.find((a) => a.id === 'B-2').fixed, '2.1.0');
  const file = join(dir, 'out.sarif');
  await scan('--sarif', file);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runs.flatMap((r) => r.results).length, 13);
});
