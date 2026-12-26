// Yarn workspaces on a Node without fs.globSync (18 and 20), which the README supports.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

delete fs.globSync;
syncBuiltinESMExports();
const { readLockfile } = await import('../src/advisories.mjs');

const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const folder = (files) => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'ws-node20-'));
  made.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(dir, name)), { recursive: true });
    fs.writeFileSync(join(dir, name), typeof text === 'string' ? text : JSON.stringify(text));
  }
  return dir;
};
const pkg = (name, dependencies) => ({ name, version: '1.0.0', dependencies });
// "unlisted" is in no lockfile: reading a manifest that must be left out fails.
const stray = pkg('stray', { unlisted: '1.0.0' });
const MANIFESTS = {
  'package.json': { name: 'root', workspaces: { packages: ['./packages/*/', 'apps/**', 'tools/{cli,gen-?}', '!packages/skip', '!./apps/old/**'] } },
  'packages/a/package.json': pkg('a', { one: '1.0.0' }),
  'packages/skip/package.json': stray,
  'packages/.hidden/package.json': stray,
  'packages/node_modules/package.json': stray,
  'packages/empty/readme': '',
  'apps/web/deep/package.json': pkg('deep', { two: '1.0.0' }),
  'apps/web/node_modules/dep/package.json': stray,
  'apps/old/x/package.json': stray,
  'tools/cli/package.json': pkg('cli', { three: '1.0.0' }),
  'tools/gen-1/package.json': pkg('gen', { four: '1.0.0', a: '1.0.0' }),
};
const DEPS = ['one', 'two', 'three', 'four'];
const want = DEPS.map((name) => ({ name, version: '1.0.0', direct: true })).sort((x, y) => (x.name < y.name ? -1 : 1));

test('Yarn 1 workspaces are read without fs.globSync', () => {
  const lock = `# yarn lockfile v1\n\n${DEPS.map((n) => `${n}@1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/${n}/-/${n}-1.0.0.tgz"\n`).join('\n')}`;
  const { packages, skipped } = readLockfile(folder({ ...MANIFESTS, 'yarn.lock': lock }), { file: 'yarn.lock' });
  assert.deepEqual(packages, want);
  assert.equal(skipped.workspace, 4);
});

test('Yarn Berry workspaces are read without fs.globSync', () => {
  const own = (name, path, deps) => `"${name}@workspace:${path}":\n  version: 0.0.0-use.local\n  resolution: "${name}@workspace:${path}"\n  dependencies:\n${deps.map((d) => `    ${d}: "npm:1.0.0"\n`).join('')}`;
  const lock = ['__metadata:\n  version: 8\n', own('root', '.', DEPS),
    ...DEPS.map((n) => `"${n}@npm:1.0.0":\n  version: 1.0.0\n  resolution: "${n}@npm:1.0.0"\n`)].join('\n');
  const { packages } = readLockfile(folder({ ...MANIFESTS, 'yarn.lock': lock }), { file: 'yarn.lock' });
  assert.deepEqual(packages, want);
});

test('workspace patterns: classes, nested braces, several stars; an unknown kind is an error, a hostile one is quick', () => {
  const lock = '# yarn lockfile v1\n\none@1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/one/-/one-1.0.0.tgz"\n';
  const long = `${'a'.repeat(200)}`;
  const run = (globs, at) => readLockfile(folder({ 'package.json': { name: 'root', workspaces: globs }, [`${at}/package.json`]: pkg('x', { one: '1.0.0' }), 'yarn.lock': lock }), { file: 'yarn.lock' }).packages[0].direct;
  for (const [glob, at, hit] of [
    ['p/[a-c]1', 'p/b1', true], ['p/[!a-c]1', 'p/b1', false], ['p/[!a-c]1', 'p/d1', true], ['p/*-x-*', 'p/a-x-x-b', true], ['p/*-x', 'p/a-xy', false],
    ['{p,q/{r,s}}/*', 'q/s/a', true], ['p/a?', 'p/a', false], ['p/a.b', 'p/a.b', true], ['p/a.*', 'p/axb', false], ['p/.*', 'p/.h', true],
    [`p/${'*a'.repeat(60)}*b`, `p/${long}`, false],
  ]) assert.equal(run([glob], at), hit, glob);
  for (const glob of ['p/!(a)', 'p/{1..3}', 'p/{a}', 'p/{a', `p/${'{a,b}'.repeat(30)}`]) assert.throws(() => run([glob], 'p/a'), /workspace pattern .* is not supported/, glob);
});
