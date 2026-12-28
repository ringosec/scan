// A bare `pnpm install` or `yarn` in the plugin: a package written into package.json but not yet in the lockfile is checked
// the way `pnpm add name@range` is.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupAdvisories, readLockfile } from '../src/advisories.mjs';
import { decide } from '../src/hook/decide.mjs';
import { parse } from '../src/hook/parse.mjs';
import { PLANTED, startStub } from './stub.mjs';

let stub;
const dirs = [];
before(async () => {
  const one = { versions: { '1.0.0': {} } };
  stub = await startStub({ packages: { [PLANTED]: one, clean: one, extra: one }, vulns: [{ id: 'MAL-0000-0', name: PLANTED, versions: 'all' }] });
});
after(() => { stub.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const project = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'ringo-hook-edited-'));
  dirs.push(dir);
  mkdirSync(join(dir, '.git'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
};
const run = (files, command, at = '.') => decide(parse(command, join(project(files), at)), { registryUrl: stub.url, lookup: (p, o) => lookupAdvisories(p, stub.url, o) });
const denied = (out) => {
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(out));
  assert.match(out.hookSpecificOutput.permissionDecisionReason, new RegExp(`${PLANTED}@1\\.0\\.0 .*MAL-0000-0`));
};
// Nothing said, and the registry not asked about any package.
const quiet = async (files, command, at) => {
  const from = stub.asked.length;
  assert.equal(await run(files, command, at), null);
  assert.deepEqual(stub.asked.slice(from).filter((q) => /\/(clean|extra|web)|\/ringo/.test(JSON.stringify(q))), []);
};

// Each lockfile holds `name`, asked for as ^1.0.0 by the root.
const pnpm = (name, { head = '', field = 'dependencies', specifier = '^1.0.0', more = '' } = {}) => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
${head}
importers:

  .:
    ${field}:
      ${name}:
        specifier: ${specifier}
        version: 1.0.0
${more}
packages:

  ${name}@1.0.0:
    resolution: {integrity: sha512-Zt1y}

snapshots:

  ${name}@1.0.0: {}
`;
const yarn1 = (name) => `# yarn lockfile v1


${name}@^1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/${name}/-/${name}-1.0.0.tgz#a350"
`;
const berry = (name, more = '') => `__metadata:
  version: 8
  cacheKey: 10c0

"${name}@npm:^1.0.0":
  version: 1.0.0
  resolution: "${name}@npm:1.0.0"
  checksum: 10c0/aa
  languageName: node
  linkType: hard

"root@workspace:.":
  version: 0.0.0-use.local
  resolution: "root@workspace:."
  dependencies:
    ${name}: "npm:^1.0.0"
  languageName: unknown
  linkType: soft
${more}`;

for (const [label, command, file, lock] of [['pnpm', 'pnpm install', 'pnpm-lock.yaml', pnpm], ['Yarn 1', 'yarn', 'yarn.lock', yarn1], ['Yarn 4', 'yarn install', 'yarn.lock', berry]]) {
  const files = (dependencies, name = 'clean') => ({ 'package.json': { name: 'root', dependencies }, [file]: lock(name) });

  test(`${label}: malware written into package.json blocks, by name or behind an alias`, async () => {
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      denied(await run({ ...files(), 'package.json': { name: 'root', [field]: { clean: '^1.0.0', [PLANTED]: '^1.0.0' } } }, command));
    }
    denied(await run(files({ clean: '^1.0.0', nice: `npm:${PLANTED}@1.0.0` }), command));
    denied(await run({ 'package.json': { dependencies: { [PLANTED]: '^1.0.0' } } }, command)); // no lockfile yet
  });

  test(`${label}: malware in the lockfile still blocks when package.json has another new name`, async () => {
    denied(await run(files({ [PLANTED]: '^1.0.0', extra: '^1.0.0' }, PLANTED), command));
  });

  test(`${label}: a harmless new name passes, and an unchanged project asks the registry for nothing`, async () => {
    assert.equal(await run(files({ clean: '^1.0.0', extra: '^1.0.0' }), command), null);
    await quiet(files({ clean: '^1.0.0' }), command);
  });

  test(`${label}: a new catalog or workspace range is one "not checked" warning`, async () => {
    const out = await run(files({ clean: '^1.0.0', extra: 'catalog:', web: 'workspace:*' }), command);
    assert.equal(out?.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(out?.systemMessage, 'Ringo Security: not checked: a git, URL, tarball, folder or workspace package (no registry lookup)');
  });
}

test('an install that refuses a changed package.json does not look names up', () => {
  const locks = (command) => parse(command, '/x').locks[0].edited;
  for (const c of ['pnpm install --frozen-lockfile', 'yarn --frozen-lockfile', 'yarn install --immutable', 'pnpm i --frozen-lockfile=true', 'bun install']) assert.equal(locks(c), undefined, c);
  for (const c of ['pnpm install', 'pnpm i --no-frozen-lockfile', 'pnpm i --frozen-lockfile=false', 'yarn', 'yarn install --no-immutable']) assert.equal(locks(c), true, c);
});

test('pnpm: an edited member blocks from the root and from its own folder', async () => {
  const more = `
  packages/web:
    dependencies:
      clean:
        specifier: ^1.0.0
        version: 1.0.0
`;
  const files = (extra) => ({
    'package.json': { dependencies: { clean: '^1.0.0' } }, 'packages/web/package.json': { name: 'web', dependencies: { clean: '^1.0.0', ...extra } },
    'pnpm-lock.yaml': pnpm('clean', { more }),
  });
  for (const at of ['.', 'packages/web']) {
    denied(await run(files({ [PLANTED]: '^1.0.0' }), 'pnpm install', at));
    await quiet(files(), 'pnpm install', at);
  }
});

test('Yarn: an edited member blocks, and the name of a member is not looked up', async () => {
  const files = (extra) => ({
    'package.json': { workspaces: ['packages/*'], dependencies: { clean: '^1.0.0' } }, 'packages/a/package.json': { name: 'web', version: '1.0.0' },
    'packages/b/package.json': { name: 'b', dependencies: { web: '^1.0.0', ...extra } }, 'yarn.lock': yarn1('clean'),
  });
  denied(await run(files({ [PLANTED]: '^1.0.0' }), 'yarn', 'packages/b'));
  await quiet(files(), 'yarn');
});

test('pnpm: own peers are checked, except optional ones and names listed in another field', async () => {
  const files = (more) => ({ 'package.json': { dependencies: { clean: '^1.0.0' }, ...more }, 'pnpm-lock.yaml': pnpm('clean') });
  denied(await run(files({ peerDependencies: { [PLANTED]: '^1.0.0' } }), 'pnpm install'));
  await quiet(files({ peerDependencies: { extra: '1.0.0' }, peerDependenciesMeta: { extra: { optional: true } } }), 'pnpm install');
  await quiet(files({ peerDependencies: { clean: '>=1' } }), 'pnpm install');
});

test('pnpm: a range that an override replaced in the lockfile is not new', async () => {
  const lock = (key) => pnpm('clean', { head: `\noverrides:\n  ${key}: 1.0.0\n`, specifier: '1.0.0' });
  for (const key of ['clean', 'clean@<2']) await quiet({ 'package.json': { dependencies: { clean: '^1.0.0' } }, 'pnpm-lock.yaml': lock(key) }, 'pnpm install');
});

test('the scan still refuses a yarn.lock that does not match package.json', () => {
  const dir = project({ 'package.json': { dependencies: { clean: '^1.0.0', extra: '^1.0.0' } }, 'yarn.lock': yarn1('clean') });
  assert.throws(() => readLockfile(dir, { file: 'yarn.lock' }), /"extra@\^1\.0\.0" is missing/);
});

test('Yarn: a lockfile cut off before the entry of a package leaves its name new, so malware blocks', async () => {
  denied(await run({ 'package.json': { dependencies: { clean: '^1.0.0', [PLANTED]: '^1.0.0' } }, 'yarn.lock': yarn1('clean') }, 'yarn'));
});

test('pnpm: a very long line in the lockfile does not hold up the check', async () => {
  const long = `a${':  '.repeat(60_000)}\u2028`;
  const from = performance.now();
  await run({ 'package.json': { dependencies: { clean: '^1.0.0' } }, 'pnpm-lock.yaml': `${pnpm('clean')}${long}\n` }, 'pnpm install');
  assert.ok(performance.now() - from < 5000);
});
