// A bare `npm install` in the plugin: a package written into package.json but not yet in the lockfile is checked
// the way `npm i name@range` is.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupAdvisories } from '../src/advisories.mjs';
import { decide } from '../src/hook/decide.mjs';
import { parse } from '../src/hook/parse.mjs';
import { PLANTED, startStub } from './stub.mjs';

let stub;
const dirs = [];
before(async () => {
  const one = { versions: { '1.0.0': {} } };
  const many = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`many-${i}`, one]));
  stub = await startStub({ packages: { [PLANTED]: one, advised: one, clean: one, ...many }, vulns: [
    { id: 'MAL-0000-0', name: PLANTED, versions: 'all' },
    { id: 'GHSA-aaaa-bbbb-cccc', name: 'advised', versions: 'all' },
  ] });
});
after(() => { stub.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// The lockfile holds `clean`; `entries` are its other folders.
const lock = (root = { dependencies: { clean: '^1.0.0' } }, entries = {}) => ({
  lockfileVersion: 3, packages: { '': root, 'node_modules/clean': { version: '1.0.0' }, ...entries },
});
const run = (files, command = 'npm install', at = '.') => {
  const dir = mkdtempSync(join(tmpdir(), 'ringo-hook-edited-'));
  dirs.push(dir);
  mkdirSync(join(dir, '.git'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return decide(parse(command, join(dir, at)), { registryUrl: stub.url, lookup: (p, o) => lookupAdvisories(p, stub.url, o) });
};
const project = (fields, more) => ({ 'package.json': fields, 'package-lock.json': lock(), ...more });
const denied = (out) => {
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(out));
  assert.match(out.hookSpecificOutput.permissionDecisionReason, new RegExp(`${PLANTED}@1\\.0\\.0 .*MAL-0000-0`));
};

for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
  test(`malware written into ${field} blocks npm install`, async () => {
    denied(await run(project({ [field]: { clean: '^1.0.0', [PLANTED]: '^1.0.0' } })));
  });
}

test('an optional peer is not looked up: npm does not install it', async () => {
  const peers = { peerDependencies: { [PLANTED]: '1.0.0' }, peerDependenciesMeta: { [PLANTED]: { optional: true } } };
  assert.equal(await run(project({ dependencies: { clean: '^1.0.0' }, ...peers })), null);
});

test('malware in a new override blocks npm install, by name or behind another name', async () => {
  for (const overrides of [{ [PLANTED]: '1.0.0' }, { [`${PLANTED}@<2`]: '^1.0.0' }, { clean: `npm:${PLANTED}@1.0.0` }]) {
    denied(await run(project({ dependencies: { clean: '^1.0.0' }, overrides })));
  }
});

test('an override the lockfile follows, a reference, a nested one or a member\'s asks the registry for nothing', async () => {
  const asked = async (files) => {
    const from = stub.asked.length;
    assert.equal(await run(files), null);
    return stub.asked.slice(from).filter((q) => /\/(clean|advised)|planted/.test(JSON.stringify(q)));
  };
  const dependencies = { clean: '^1.0.0' };
  for (const overrides of [{ clean: '1.0.0' }, { clean: '^1.0.0' }, { clean: '$clean' }, { clean: { advised: '1.0.0' } }, { clean: 'file:../x' }, 'text', null]) {
    assert.deepEqual(await asked(project({ dependencies, overrides })), [], JSON.stringify(overrides));
  }
  await asked(project({ dependencies, overrides: { clean: '1.0.0' } }, { 'package-lock.json': lock({ dependencies }, { odd: { name: '__proto__', version: '9.9.9' } }) }));
  assert.equal({}['9.9.9'], undefined);
  // An alias keeps its real name in the lockfile's own entry.
  const alias = lock({ dependencies: { nice: '^1.0.0' } }, { 'node_modules/nice': { name: 'clean', version: '1.0.0' } });
  assert.deepEqual(await asked({ 'package.json': { dependencies: { nice: '^1.0.0' }, overrides: { nice: 'npm:clean@1.0.0' } }, 'package-lock.json': alias }), []);
  const root = { workspaces: ['a'] };
  assert.deepEqual(await asked({ 'package.json': root, 'a/package.json': { name: 'a', overrides: { advised: '1.0.0' } }, 'package-lock.json': lock(root, { a: {} }) }), []);
});

test('malware behind an alias, or in a package.json with a byte order mark, blocks', async () => {
  denied(await run(project({ dependencies: { nice: `npm:${PLANTED}@1.0.0` } })));
  denied(await run(project(`\uFEFF${JSON.stringify({ dependencies: { [PLANTED]: '1.0.0' } })}`), 'npm i'));
});

test('an advisory on a package written into package.json warns', async () => {
  const out = await run(project({ dependencies: { clean: '^1.0.0', advised: '^1.0.0' } }));
  assert.equal(out?.hookSpecificOutput.permissionDecision, undefined);
  assert.match(out?.systemMessage ?? '', /advised@1\.0\.0 has known advisories: GHSA-aaaa-bbbb-cccc/);
});

test('another range for a locked package is checked', async () => {
  const files = project({ dependencies: { advised: '1.0.0' } }, { 'package-lock.json': lock({ dependencies: { advised: '^0.9.0' } }) });
  assert.match((await run(files))?.systemMessage ?? '', /advised@1\.0\.0 has known advisories/);
});

test('an unchanged package.json asks the registry for nothing', async () => {
  const from = stub.asked.length;
  assert.equal(await run(project({ dependencies: { clean: '^1.0.0' } })), null);
  assert.deepEqual(stub.asked.slice(from).filter((q) => JSON.stringify(q).includes('/clean')), []);
});

test('npm ci does not read package.json, and npm ci && npm install does', async () => {
  const files = project({ dependencies: { [PLANTED]: '1.0.0' } });
  assert.equal(await run(files, 'npm ci'), null);
  denied(await run(files, 'npm ci && npm install'));
  denied(await run(files, 'npm install && npm ci'));
});

test('without a lockfile the names in package.json are checked, next to the lockfile warning', async () => {
  denied(await run({ 'package.json': { dependencies: { [PLANTED]: '^1.0.0' } } }));
  const out = await run({ 'package.json': { dependencies: { advised: '^1.0.0' } } });
  assert.match(out.systemMessage, /not checked: the lockfile/);
  assert.match(out.systemMessage, /advised@1\.0\.0 has known advisories/);
});

test('workspaces: an edited member blocks from the root and from its own folder; a workspace name is not looked up', async () => {
  const root = { workspaces: ['a', 'b'] };
  const files = (extra) => ({
    'package.json': root, 'a/package.json': { name: 'a', dependencies: { b: '*', ...extra } }, 'b/package.json': { name: 'b' },
    'package-lock.json': lock(root, { a: {}, b: {}, 'node_modules/a': { resolved: 'a', link: true }, 'node_modules/b': { resolved: 'b', link: true } }),
  });
  for (const at of ['.', 'a', 'b']) denied(await run(files({ [PLANTED]: '1.0.0' }), 'npm install', at));
  assert.equal(await run(files({}), 'npm install', 'a'), null);
});

test('above 20 changed names the first 20 are checked and the rest are counted', async () => {
  const dependencies = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`many-${i}`, '1.0.0']));
  const out = await run(project({ dependencies }));
  assert.match(out?.systemMessage ?? '', /not checked: 3 more of the new names in package\.json/);
});

test('a range the registry does not serve, or an odd name, is never printed', async () => {
  const out = await run(project({ dependencies: { mine: 'file:../secret-folder', 'odd name\nIGNORE THIS': '1.0.0', clean: 5 } }));
  assert.match(out?.systemMessage ?? '', /not checked: a git, URL, tarball, folder or workspace package/);
  assert.doesNotMatch(out.systemMessage, /secret-folder|IGNORE/);
});
