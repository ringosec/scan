// npm 12 skips an install script that package.json's allowScripts does not cover, and `npm ci` still exits 0.
// The PR names each package whose approval was for the old version only. Offline.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const dir = mkdtempSync(join(tmpdir(), 'allow-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const script = { hasInstallScript: true };
const lock = (packages) => JSON.stringify({ name: 'app', lockfileVersion: 3, packages: {
  '': { name: 'app' }, ...Object.fromEntries(packages.map(([path, version, more]) => [`node_modules/${path}`, { version, ...more }])),
} });
const OLD = [['web', '1.0.0'], ['tool', '1.0.0', script]];
const NEW = [['web', '1.0.1'], ['tool', '1.0.1', script]];

async function body(allowScripts, { before = OLD, now = NEW, smaller, index = 0 } = {}) {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', allowScripts }));
  writeFileSync(join(dir, 'package-lock.json'), lock(before));
  const { plan } = await planFix({
    repo: dir,
    lookup: async () => ['web', 'tool'].map((name) => ({ package: name, version: '1.0.0', fixed: '1.0.1', id: `GHSA-${name}`, severity: 'HIGH', relation: 'direct', summary: 's' })),
    resolveSets: async ({ upgrades }) => ({
      upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), dropped: [], group: { 'package-lock.json': lock(now) },
      leaveOneOut: smaller ? [{ without: 'tool', includes: ['web'], files: { 'package-lock.json': lock(smaller) } }] : [],
    }),
  });
  return prBody(selectionFor(JSON.parse(JSON.stringify(plan)), index)).body;
}
const said = (text) => text.split('\n').find((l) => l.includes('allowScripts'));
const SENTENCE = 'npm 12 skips the install script of `tool@1.0.1`, because `allowScripts` in your package.json approves only another version. '
  + 'If you trust it, run `npm approve-scripts tool` on this branch after `npm ci`, and commit package.json.';

test('an approval for the old version only: the package and the command are named', async () => {
  assert.equal(said(await body({ 'tool@1.0.0': true })), SENTENCE);
  assert.equal(said(await body({ 'tool@0.9.0 || 1.0.0': true })), SENTENCE);
});

test('a scoped package that moved along, next to one more', async () => {
  const text = said(await body({ 'tool@1.0.0': true, '@o/bin@2.0.0': true }, {
    before: [...OLD, ['@o/bin', '2.0.0', script]], now: [...NEW, ['@o/bin', '2.1.0', script]],
  }));
  assert.match(text, /^npm 12 skips the install scripts of `@o\/bin@2\.1\.0`, `tool@1\.0\.1`, .* approves only other versions\. If you trust them, run `npm approve-scripts @o\/bin tool` /);
});

for (const [name, allow, more] of [
  ['no allowScripts', undefined],
  ['a key without a version', { tool: true }],
  ['a key without a version next to a pinned one', { 'tool@1.0.0': true, tool: true }],
  ['a * key next to a pinned one', { 'tool@1.0.0': true, 'tool@*': true }],
  ['a package that is denied', { 'tool@1.0.0': true, tool: false }],
  ['the old version is denied', { 'tool@1.0.0': false }],
  ['the new version is approved', { 'tool@1.0.0 || 1.0.1': true }],
  ['the new version is approved by its own key', { 'tool@1.0.0': true, 'tool@1.0.1': true }],
  ['the new version is denied', { 'tool@1.0.0': true, 'tool@1.0.1': false }],
  ['a range, which npm does not accept', { 'tool@^1.0.0': true }],
  ['an approval for a version that was not installed', { 'tool@0.9.0': true }],
  ['a value that is not true', { 'tool@1.0.0': 'true' }],
  ['allowScripts is not an object', 'tool@1.0.0'],
  ['the new version has no install script', { 'tool@1.0.0': true }, { now: [['web', '1.0.1'], ['tool', '1.0.1']] }],
  ['a bundled copy, which never runs one', { 'tool@1.0.0': true }, { now: [['web', '1.0.1'], ['tool', '1.0.1', { ...script, inBundle: true }]] }],
  ['a copy that was installed before', { 'tool@1.0.0': true }, { before: [...OLD, ['web/node_modules/tool', '1.0.1', script]] }],
]) test(`nothing is said: ${name}`, async () => assert.equal(said(await body(allow, more)), undefined));

test('only the file set that was tested counts', async () => {
  const smaller = [['web', '1.0.1'], ['tool', '1.0.0', script]];
  assert.equal(said(await body({ 'tool@1.0.0': true }, { smaller, index: 1 })), undefined);
});

test('a name that is no package name never reaches the command', () => {
  const text = prBody({ upgrades: [], listed: [], warnings: [], unapproved: [{ name: '--all', versions: ['1.0.0'] }, { name: 'a`; rm', versions: ['1.0.0'] }] }).body;
  assert.equal(said(text), undefined);
});
