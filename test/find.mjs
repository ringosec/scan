// `ringosec scan`: code findings plus OSV advisories, against a local stub. Never the live API.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
const repo = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'find-'));
  made.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
};

const vuln = (id, severity, name, ...ranges) => ({
  id, summary: `${name} is bad`, database_specific: severity ? { severity } : {},
  affected: [
    { package: { ecosystem: 'PyPI', name }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '99.0.0' }] }] },
    { package: { ecosystem: 'npm', name }, ranges: ranges.map(([introduced, fixed]) => ({ type: 'SEMVER', events: fixed ? [{ introduced }, { fixed }] : [{ introduced }] })) },
  ],
});
const VULNS = {
  'GHSA-low': vuln('GHSA-low', 'LOW', 'direct-dep', ['0', '1.5.0']),
  'GHSA-crit': vuln('GHSA-crit', 'CRITICAL', 'deep-dep', ['0', '1.0.0'], ['2.0.0-rc.1', '2.10.0']),
  'GHSA-nofix': vuln('GHSA-nofix', null, 'deep-dep', ['0']),
};
const HITS = { 'direct-dep@1.0.0': ['GHSA-low'], 'deep-dep@2.9.0': ['GHSA-nofix', 'GHSA-crit'] };

let server, url, asked, mode;
before(async () => {
  server = createServer(async (req, res) => {
    if (mode === 'down') return res.writeHead(503).end('nope');
    if (mode === 'garbage') return res.end('<html>');
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/v1/querybatch') {
      const { queries } = JSON.parse(body);
      asked.push(...queries);
      return res.end(JSON.stringify({ results: queries.map((q) => {
        const ids = HITS[`${q.package.name}@${q.version}`] ?? [];
        // deep-dep answers in two pages
        if (ids.length > 1) {
          return q.page_token ? { vulns: ids.slice(1).map((id) => ({ id })) } : { vulns: [{ id: ids[0] }], next_page_token: 'p2' };
        }
        return ids.length ? { vulns: ids.map((id) => ({ id })) } : {};
      }) }));
    }
    const v = VULNS[decodeURIComponent(req.url.replace('/v1/vulns/', ''))];
    res.writeHead(v ? 200 : 404).end(JSON.stringify(v ?? {}));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const cli = (args, { osv = url, as = 'up' } = {}) => {
  asked = []; mode = as;
  return new Promise((done) => execFile('node', [CLI, ...args], { env: { ...process.env, RINGOSEC_OSV_URL: osv }, timeout: 60_000 },
    (err, stdout, stderr) => done({ code: err ? err.code : 0, stdout, stderr })));
};

const LOCK = {
  lockfileVersion: 3,
  packages: {
    '': { name: 'app', dependencies: { 'direct-dep': '^1', local: '*', gitdep: 'github:a/b', filedep: 'file:x.tgz' }, devDependencies: { aliased: 'npm:real-name@1' } },
    'node_modules/direct-dep': { version: '1.0.0', resolved: 'https://registry.npmjs.org/direct-dep/-/direct-dep-1.0.0.tgz' },
    'node_modules/direct-dep/node_modules/deep-dep': { version: '2.9.0' },
    'node_modules/aliased': { name: 'real-name', version: '1.0.0', dev: true },
    'node_modules/local': { resolved: 'packages/local', link: true },
    'packages/local': { name: 'local', version: '0.0.0', dependencies: { wsdep: '1' } },
    'node_modules/wsdep': { version: '1.0.0' },
    'node_modules/gitdep': { version: '1.0.0', resolved: 'git+ssh://git@github.com/a/b.git#abc' },
    'node_modules/filedep': { version: '1.0.0', resolved: 'file:x.tgz' },
  },
};
const clean = (extra = {}) => repo({ 'ok.js': 'export const a = 1;\n', 'package-lock.json': LOCK, ...extra });
const dirty = () => clean({ 'finding.js': 'export const run = (input) => eval(input);\n' });
const json = (r) => JSON.parse(r.stdout);

test('advisories: severity order, fixed version for the installed range, direct or transitive', async () => {
  const r = await cli(['scan', clean(), '--json']);
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(json(r).dependencies.advisories.map(({ summary, ...a }) => a), [
    { package: 'deep-dep', version: '2.9.0', id: 'GHSA-crit', severity: 'CRITICAL', fixed: '2.10.0', relation: 'transitive' },
    { package: 'direct-dep', version: '1.0.0', id: 'GHSA-low', severity: 'LOW', fixed: '1.5.0', relation: 'direct' },
    { package: 'deep-dep', version: '2.9.0', id: 'GHSA-nofix', severity: 'UNKNOWN', fixed: null, relation: 'transitive' },
  ]);
});

test('only registry names and versions are sent; links, git and file dependencies are skipped and counted', async () => {
  const r = await cli(['scan', clean(), '--json']);
  assert.deepEqual([...new Set(asked.map((q) => `${q.package.ecosystem}:${q.package.name}@${q.version}`))].sort(),
    ['npm:deep-dep@2.9.0', 'npm:direct-dep@1.0.0', 'npm:real-name@1.0.0', 'npm:wsdep@1.0.0']);
  assert.deepEqual(json(r).dependencies.skipped, { workspace: 1, git: 1, file: 1, noVersion: 0 });
  assert.equal(json(r).dependencies.checked, 4);
});

test('lockfileVersion 2 is read', async () => {
  const r = await cli(['scan', clean({ 'package-lock.json': { ...LOCK, lockfileVersion: 2, dependencies: {} } }), '--json']);
  assert.equal(json(r).dependencies.advisories.length, 3);
});

test('code findings and advisories in one run, readable, same output twice', async () => {
  const dir = dirty();
  const a = await cli(['scan', dir]), b = await cli(['scan', dir]);
  assert.equal(a.code, 1, a.stderr);
  assert.match(a.stdout, /finding\.js:1 /);
  assert.match(a.stdout, /CRITICAL +deep-dep@2\.9\.0 +2 advisories +fixed in 2\.10\.0 \(1 of 2; no fixed version for the rest\) +transitive/);
  assert.match(a.stdout, /no fixed version/);
  assert.match(a.stdout, /skipped: 1 workspace link, 1 git, 1 file/);
  assert.equal(a.stdout, b.stdout);
});

test('nothing found exits 0', async () => {
  const r = await cli(['scan', repo({ 'ok.js': 'export const a = 1;\n', 'package-lock.json': { lockfileVersion: 3, packages: { '': {} } } })]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /clean/i);
});

test('code findings alone exit 1', async () => {
  const r = await cli(['scan', repo({ 'f.js': 'export const run = (input) => eval(input);\n', 'package-lock.json': { lockfileVersion: 3, packages: { '': {} } } })]);
  assert.equal(r.code, 1, r.stderr + r.stdout);
});

for (const [name, opts] of [['unreachable', { osv: 'http://127.0.0.1:1' }], ['503', { as: 'down' }], ['not JSON', { as: 'garbage' }]]) {
  test(`OSV ${name}: says the advisory check did not run, exit 2, never clean`, async () => {
    const r = await cli(['scan', clean()], opts);
    assert.equal(r.code, 2, r.stderr + r.stdout);
    assert.match(r.stdout, /advisory check did not run/i);
    assert.doesNotMatch(r.stdout, /clean|no known advisories/i);
  });
}

const BAD = [
  ['not JSON', { 'package-lock.json': '{oops' }, /package-lock\.json is not valid JSON/],
  ['null', { 'package-lock.json': 'null' }, /malformed/],
  ['no packages', { 'package-lock.json': { lockfileVersion: 3 } }, /malformed.*packages/],
  ['bad entry', { 'package-lock.json': { lockfileVersion: 3, packages: { 'node_modules/a': 7 } } }, /malformed.*node_modules\/a/],
  ['bad version', { 'package-lock.json': { lockfileVersion: 3, packages: { 'node_modules/a': { version: 7 } } } }, /malformed.*node_modules\/a/],
  ['lockfile v1', { 'package-lock.json': { lockfileVersion: 1, dependencies: {} } }, /lockfileVersion 1 is not supported/],
  ['yarn', { 'yarn.lock': '' }, /malformed yarn\.lock/],
  ['pnpm 8', { 'pnpm-lock.yaml': "lockfileVersion: '6.0'\n" }, /pnpm-lock\.yaml lockfileVersion 6\.0 is not supported/],
  ['no lockfile', {}, /no package-lock\.json/],
];
for (const [name, files, message] of BAD) {
  test(`lockfile ${name}: clear error, exit 2, no stack trace`, async () => {
    const r = await cli(['scan', repo({ 'ok.js': 'export const a = 1;\n', ...files })]);
    assert.equal(r.code, 2, r.stderr + r.stdout);
    assert.match(r.stdout, message);
    assert.doesNotMatch(r.stdout + r.stderr, /\n\s+at /);
  });
}

test('not a git repository: clear error, exit 2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'find-'));
  made.push(dir);
  const r = await cli(['scan', dir]);
  assert.equal(r.code, 2, r.stderr + r.stdout);
  assert.match(r.stdout, /code check did not run.*git/i);
});

test('control characters from the lockfile or OSV do not reach the terminal', async () => {
  const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/direct-dep': { version: '1.0.0' }, 'node_modules/x': { name: 'e\u001b[2Jvil', version: '1.0.0', resolved: 'git+x' } } };
  VULNS['GHSA-low'].summary = 'x\u001b[2Jy';
  const r = await cli(['scan', repo({ 'package-lock.json': lock })]);
  assert.equal(r.code, 1);
  assert.ok(!r.stdout.includes('\u001b'));
});

test('isMalware: MAL- id or alias, or CWE-506; never a withdrawn or ordinary advisory', async () => {
  const { isMalware } = await import('../src/advisories.mjs');
  assert.equal(isMalware({ id: 'MAL-2025-1' }), true);
  assert.equal(isMalware({ id: 'GHSA-x', aliases: ['MAL-2025-1'] }), true);
  assert.equal(isMalware({ id: 'GHSA-x', database_specific: { cwe_ids: ['CWE-506'] } }), true);
  assert.equal(isMalware({ id: 'MAL-2025-1', withdrawn: '2025-01-01T00:00:00Z' }), false);
  assert.equal(isMalware({ id: 'GHSA-x', aliases: ['CVE-1'], database_specific: { cwe_ids: ['CWE-79'] } }), false);
});

test('advisories.mjs does not pull in ESLint or the engine', () => {
  const imports = readFileSync('src/advisories.mjs', 'utf8').match(/(from|import\()\s*'[^']+'/g);
  assert.ok(imports.every((i) => i.includes("'node:")), imports.join(', '));
});

test('--help says what leaves the machine; bad usage exits 2', async () => {
  const help = await cli(['--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /package names and versions[^]*sent to OSV/i);
  assert.match(help.stdout, /source code never leaves/i);
  for (const args of [[], ['nope'], ['scan', '--wat'], ['scan', 'a', 'b']]) {
    const r = await cli(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /usage/i);
  }
});
