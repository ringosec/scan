// A bare install inside a workspace folder reads the lockfile at the workspace root, as npm, pnpm and Yarn do.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupAdvisories } from '../src/advisories.mjs';
import { decide } from '../src/hook/decide.mjs';
import { parse } from '../src/hook/parse.mjs';
import { PLANTED, startStub } from './stub.mjs';

const npm = (name, more) => JSON.stringify({ lockfileVersion: 3, packages: { '': { workspaces: ['packages/*'] }, 'packages/web': {}, [`node_modules/${name}`]: { version: '1.0.0' }, ...more } });
const pnpm = (name) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/web:\n    dependencies:\n      ${name}:\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:\n\n  ${name}@1.0.0:\n    resolution: {integrity: sha512-Zt1y}\n\nsnapshots:\n\n  ${name}@1.0.0: {}\n`;
const yarn = (name) => `# yarn lockfile v1\n\n\n${name}@1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/${name}/-/${name}-1.0.0.tgz#a350"\n`;
const TOOLS = [['npm ci', 'package-lock.json', npm], ['pnpm install', 'pnpm-lock.yaml', pnpm], ['yarn', 'yarn.lock', yarn]];

let stub;
const dirs = [];
before(async () => {
  const one = { versions: { '1.0.0': {} } };
  stub = await startStub({ packages: { [PLANTED]: one, fine: one }, vulns: [{ id: 'MAL-0000-0', name: PLANTED, versions: 'all' }] });
});
after(() => { stub.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const run = (command, at, files, name = PLANTED) => {
  const top = mkdtempSync(join(tmpdir(), 'ringo-hook-member-'));
  dirs.push(top);
  const all = {
    '.git/HEAD': '', 'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
    'packages/web/package.json': JSON.stringify({ name: 'web', dependencies: { [name]: '1.0.0' } }),
    'tools/x/package.json': '{}', ...files,
  };
  for (const [name, body] of Object.entries(all)) { mkdirSync(dirname(join(top, name)), { recursive: true }); writeFileSync(join(top, name), body); }
  return decide(parse(command, join(top, at)), { registryUrl: stub.url, lookup: (p, o) => lookupAdvisories(p, stub.url, o) });
};
const denied = (out) => assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(out));
const unchecked = (out) => {
  assert.equal(out?.hookSpecificOutput.permissionDecision, undefined, JSON.stringify(out));
  assert.match(out?.systemMessage ?? '', /not checked: the lockfile \(no readable /);
};

for (const [command, file, lock] of TOOLS) {
  test(`${command} in a workspace folder checks the root ${file}`, async () => {
    denied(await run(command, 'packages/web', { [file]: lock(PLANTED) }));
    denied(await run(`cd packages/web && ${command}`, '.', { [file]: lock(PLANTED) }));
    assert.equal(await run(command, 'packages/web', { [file]: lock('fine') }, 'fine'), null);
  });
  test(`${command} in a folder outside the workspaces stays unchecked`, async () => {
    unchecked(await run(command, 'tools/x', { [file]: lock(PLANTED) }));
  });
  test(`${command}: a lockfile of the folder's own decides`, async () => {
    assert.equal(await run(command, 'packages/web', { [file]: lock(PLANTED), [`packages/web/${file}`]: lock('fine') }, 'fine'), null);
  });
  test(`${command} does not look above the top of the repository`, async () => {
    // The folder names no package itself, so only the lockfile above can block.
    const files = { [file]: lock(PLANTED), 'packages/web/package.json': '{"name":"web"}' };
    denied(await run(command, 'packages/web', files));
    unchecked(await run(command, 'packages/web', { ...files, 'packages/web/.git/HEAD': '' }));
  });
  if (file !== 'package-lock.json') test(`${command} at the top of a repository without a lockfile checks its own package.json`, async () => {
    denied(await run(command, 'packages/web', { [file]: lock('fine'), 'packages/web/.git/HEAD': '' }));
  });
}

test('npm ci: a folder the root only links to is not a workspace', async () => {
  const { packages, ...rest } = JSON.parse(npm(PLANTED, { 'tools/x': {} }));
  unchecked(await run('npm ci', 'tools/x', { 'package-lock.json': JSON.stringify({ ...rest, packages: { ...packages, '': {} } }) }));
});
test('npm ci in a workspace folder: a shrinkwrap at the root wins', async () => {
  denied(await run('npm ci', 'packages/web', { 'npm-shrinkwrap.json': npm(PLANTED), 'package-lock.json': npm('fine') }));
});
test('npm ci in a workspace folder: a cut-off root lockfile warns', async () => {
  unchecked(await run('npm ci', 'packages/web', { 'package-lock.json': npm(PLANTED).slice(0, -9) }));
});
