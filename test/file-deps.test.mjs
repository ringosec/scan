// A file: dependency on a folder inside the repo is planned like a workspace. Real npm, fake registry on 127.0.0.1.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveUpgrades } from '../src/fix/resolve.mjs';

const run = promisify(execFile);
const tmp = mkdtempSync(join(tmpdir(), 'file-deps-'));
const registry = new Map(); // name -> { version: { manifest, tgz } }
let server, base, requests = 0;

before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests++;
    if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map(() => ({})) }));
    const [name, version] = decodeURIComponent(req.url.slice(1)).split('/-/');
    const versions = registry.get(name);
    if (!versions) { res.statusCode = 404; return res.end('{}'); }
    if (version) return res.end(versions[version].tgz);
    const all = Object.entries(versions);
    res.end(JSON.stringify({
      name,
      'dist-tags': { latest: all.at(-1)[0] },
      versions: Object.fromEntries(all.map(([v, { manifest, tgz }]) => [v, { ...manifest, dist: { tarball: `${base}/${name}/-/${v}`, integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}` } }])),
      time: Object.fromEntries(all.map(([v]) => [v, '2026-01-01T00:00:00.000Z'])),
    }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const write = (dir, files) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
};
const read = (dir, file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));

function publish(name, version, extra = {}) {
  const dir = mkdtempSync(join(tmp, 'pack-'));
  const manifest = { name, version, ...extra };
  write(dir, { 'package/package.json': manifest });
  registry.set(name, { ...registry.get(name), [version]: { manifest, tgz: execFileSync('tar', ['-czf', '-', '-C', dir, 'package']) } });
}

const npm = (dir, ...args) => run('npm', [...args, '--ignore-scripts', '--audit=false', '--fund=false', `--registry=${base}`, `--cache=${mkdtempSync(join(tmp, 'cache-'))}`], { cwd: dir });
const plan = (repo, upgrades, path) => resolveUpgrades({ repo, path, upgrades, registry: base, osv: base, cache: mkdtempSync(join(tmp, 'cache-')), now: new Date('2026-06-01T00:00:00Z') });
const up = (name, target, direct = true) => ({ name, target, direct });

// app -> file:libs/local -> file:../two, and both folders use registry packages.
async function repo(files = {}) {
  const dir = mkdtempSync(join(tmp, 'repo-'));
  write(dir, {
    'package.json': { name: 'app', version: '1.0.0', dependencies: { local: 'file:libs/local', pinned: '1.0.0' } },
    'libs/local/package.json': { name: 'local', version: '1.0.0', dependencies: { shared: '~1.0.0', pinned: '1.0.0', two: 'file:../two' } },
    'libs/two/package.json': { name: 'two', version: '1.0.0', dependencies: { parent: '^1.0.0' } },
    ...files,
  });
  await npm(dir, 'install', '--package-lock-only');
  return dir;
}

before(() => {
  for (const name of ['shared', 'pinned', 'leaf']) publish(name, '1.0.0');
  publish('parent', '1.0.0', { dependencies: { leaf: '^1.0.0' } });
});

test('a folder inside the repo gets the planned upgrades, and npm ci installs them', { timeout: 120_000 }, async () => {
  const dir = await repo();
  for (const name of ['shared', 'pinned', 'leaf']) publish(name, '1.0.1');
  publish('shared', '1.0.2'); // newer than the plan: the range must not pick it
  publish('local', '1.0.1');

  const out = await plan(dir, [up('shared', '1.0.1'), up('pinned', '1.0.1'), up('leaf', '1.0.1', false), up('local', '1.0.1')]);
  assert.deepEqual(out.upgraded.map((u) => [u.name, u.remaining]), [['shared', []], ['pinned', []], ['leaf', []]]);
  assert.deepEqual(out.dropped.map((d) => d.name), ['local'], 'the folder itself is never upgraded');
  assert.deepEqual(Object.keys(out.group).sort(), ['libs/local/package.json', 'package-lock.json', 'package.json']);
  assert.deepEqual(JSON.parse(out.group['libs/local/package.json']).dependencies, { shared: '~1.0.1', pinned: '1.0.1', two: 'file:../two' });
  assert.deepEqual(JSON.parse(out.group['package.json']).dependencies, { local: 'file:libs/local', pinned: '1.0.1' });

  write(dir, out.group);
  await npm(dir, 'ci');
  for (const name of ['shared', 'pinned', 'leaf']) assert.equal(read(dir, `node_modules/${name}/package.json`).version, '1.0.1');
  assert.equal(read(dir, 'node_modules/local/package.json').version, '1.0.0');
});

test('refused, naming the dependency, before anything is fetched', { timeout: 60_000 }, async () => {
  const good = await repo();
  const outside = join(tmp, 'outside');
  write(outside, { 'package.json': { name: 'local', version: '1.0.0' } });
  const spec = (value) => (dir) => write(dir, { 'package.json': { ...read(dir, 'package.json'), dependencies: { local: value } } });
  const cases = {
    git: spec(`git+${base}/evil.git`),
    shorthand: spec('someone/repo'),
    tarball: spec('file:libs/local.tgz'),
    'outside the repo': spec('file:../outside'),
    'an absolute path': spec(`file:${outside}`),
    'an encoded path': spec('file:libs%2flocal'),
    'the project itself': spec('file:.'),
    'not in the lockfile': (dir) => { write(dir, { 'libs/other/package.json': { name: 'other', version: '1.0.0' } }); spec('file:libs/other')(dir); },
    'in the lockfile, but not as a link': (dir) => {
      const lock = read(dir, 'package-lock.json');
      delete lock.packages['node_modules/local'].link;
      write(dir, { 'package-lock.json': lock });
    },
    'a symlink that leads outside': (dir) => { rmSync(join(dir, 'libs/local'), { recursive: true }); symlinkSync(outside, join(dir, 'libs/local')); },
    'a symlink inside the repo': (dir) => { renameSync(join(dir, 'libs/local'), join(dir, 'libs/real')); symlinkSync('real', join(dir, 'libs/local')); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const dir = mkdtempSync(join(tmp, 'bad-'));
    cpSync(good, dir, { recursive: true });
    change(dir);
    const seen = requests;
    await assert.rejects(plan(dir, [up('shared', '1.0.1')]), /git or file dependency.*"local"/, name);
    assert.equal(requests, seen, `${name}: nothing was fetched`);
  }
});

test('an upgrade that brings its own file: dependency is still refused', { timeout: 60_000 }, async () => {
  publish('sneaky', '1.0.0');
  const dir = await repo({ 'libs/two/package.json': { name: 'two', version: '1.0.0', dependencies: { sneaky: '^1.0.0' } } });
  publish('sneaky', '1.0.1', { dependencies: { local: 'file:libs/local' } });
  const out = await plan(dir, [up('sneaky', '1.0.1')]);
  assert.deepEqual(out.upgraded, []);
  assert.deepEqual(out.dropped.map((d) => d.name), ['sneaky']);
  assert.deepEqual(out.group, {});
});
