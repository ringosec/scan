// The text report names the direct dependency behind a transitive one, says when the fix is a major version,
// and ends with a next step that fits both kinds. --json stays as it was.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
// name -> the version its one advisory is fixed in; a name that is not here has no advisory.
const FIXED = { bad: '1.0.1', shared: '1.0.1', deep: '1.0.1', loop: '1.0.1', own: '2.0.0', zero: '0.3.0', patch: '0.2.5', leaf: '1.0.1' };
const dirs = [];
let server, url;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/querybatch') {
      return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: FIXED[q.package.name] && q.version !== FIXED[q.package.name] ? [{ id: `X-${q.package.name}` }] : [] })) }));
    }
    const id = req.url.split('/').pop(), name = id.slice(2);
    res.end(JSON.stringify({ id, summary: 's', database_specific: { severity: 'HIGH' }, affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: FIXED[name] }] }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'via-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries({ 'a.js': 'export const a = 1;\n', ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof text === 'string' ? text : JSON.stringify(text));
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}
const scan = (dir, ...args) => new Promise((done) => execFile('node', [CLI, 'scan', dir, ...args],
  { env: { ...process.env, RINGOSEC_OSV_URL: url }, timeout: 120_000 }, (err, stdout) => done(stdout)));
const at = (version, dependencies) => ({ version, ...(dependencies && { dependencies: Object.fromEntries(dependencies.map((n) => [n, '*'])) }) });
const npm = (packages) => repo({ 'package-lock.json': { lockfileVersion: 3, packages } });
// name@version -> what the line says after "fixed in"
const lines = (out) => Object.fromEntries([...out.matchAll(/^ {2}HIGH +(\S+) {2}\S+ {2}fixed in (.*?) {2}s$/gm)].map((m) => [m[1], m[2]]));

test('npm: parents, depth, cycles, direct, workspaces, major, JSON', async () => {
  const dir = npm({
    '': { workspaces: ['pkg/*'], ...at('1.0.0', ['one', 'two', 'own', 'zero', 'patch', 'bad\u001b[31m\nName']) },
    'pkg/w': at('1.0.0', ['wdep']),
    'node_modules/w': { link: true, resolved: 'pkg/w' },
    'node_modules/one': at('1.0.0', ['shared', 'mid', 'own']),
    'node_modules/two': at('1.0.0', ['shared']),
    'node_modules/shared': at('1.0.0'),
    'node_modules/mid': at('1.0.0', ['lower']),
    'node_modules/lower': at('1.0.0', ['deep', 'loop']),
    'node_modules/deep': at('1.0.0'),
    'node_modules/loop': at('1.0.0', ['mid']),
    'node_modules/own': at('1.0.0'),
    'node_modules/zero': at('0.2.0'),
    'node_modules/patch': at('0.2.0'),
    'node_modules/wdep': at('1.0.0'),
    'node_modules/wdep/node_modules/leaf': at('1.0.0'),
    'node_modules/bad\u001b[31m\nName': at('1.0.0', ['bad']),
    'node_modules/bad': at('1.0.0'),
  });
  // wdep's own copy of leaf is reached only when wdep names it
  const out = await scan(dir);
  assert.deepEqual(lines(out), {
    'bad@1.0.0': '1.0.1  via bad [31m Name',
    'deep@1.0.0': '1.0.1  via one',
    'leaf@1.0.0': '1.0.1  transitive',
    'loop@1.0.0': '1.0.1  via one',
    'own@1.0.0': '2.0.0 major  direct',
    'shared@1.0.0': '1.0.1  via one +1 more',
    'zero@0.2.0': '0.3.0 major  direct',
    'patch@0.2.0': '0.2.5  direct',
  });
  assert.ok(!out.includes('\u001b'), out);
  assert.match(out, /^Next: upgrade the packages above that are direct to their "fixed in" versions; for the others, upgrade the package named after "via", which may not be enough; then run `ringosec scan` again\./m);
  const json = JSON.parse(await scan(dir, '--json')).dependencies;
  assert.deepEqual(Object.keys(json), ['ran', 'checked', 'skipped', 'advisories']);
  for (const a of json.advisories) assert.deepEqual(Object.keys(a), ['package', 'version', 'id', 'severity', 'fixed', 'relation', 'summary']);
});

const pnpm = (snapshots) => repo({ 'package.json': {}, 'pnpm-lock.yaml': `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      one:
        specifier: ^1
        version: 1.0.0(peer@1.0.0)

packages:

  deep@1.0.0:
    resolution: {integrity: x}

  mid@1.0.0:
    resolution: {integrity: x}

  one@1.0.0:
    resolution: {integrity: x}

snapshots:
${snapshots}` });

test('pnpm: from the snapshots, or "transitive" when they do not say', async () => {
  const says = pnpm(`
  deep@1.0.0: {}

  mid@1.0.0:
    dependencies:
      deep: 1.0.0

  one@1.0.0(peer@1.0.0):
    dependencies:
      mid: 1.0.0
`);
  assert.equal(lines(await scan(says))['deep@1.0.0'], '1.0.1  via one');
  assert.equal(lines(await scan(pnpm('\n  deep@1.0.0: {}\n')))['deep@1.0.0'], '1.0.1  transitive');
});

test('yarn: through the entries', async () => {
  const dir = repo({
    'package.json': { dependencies: { one: '^1' } },
    'yarn.lock': `# yarn lockfile v1

deep@*:
  version "1.0.0"

mid@*:
  version "1.0.0"
  dependencies:
    deep "*"

one@^1:
  version "1.0.0"
  dependencies:
    mid "*"
`,
  });
  assert.equal(lines(await scan(dir))['deep@1.0.0'], '1.0.1  via one');
});
