// Did the test run load a package? Read from the coverage files a real `node --test` run writes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { LIMITS, touched } from '../src/fix/touched.mjs';

const RUNNER = 'node:internal/test_runner/test';

function folder(t, files = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'touched-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'cov'));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
const saved = (...urls) => JSON.stringify({ result: urls.map((url) => ({ scriptId: '1', url, functions: [] })) });
const ask = (root, ...names) => touched({ root, coverage: join(root, 'cov'), names });

test('a real test run: the package it loads ran, the other was not seen', (t) => {
  const root = folder(t, {
    'package.json': '{"name":"planted"}',
    'node_modules/used/index.js': "require('inner'); module.exports = 1;",
    'node_modules/used/node_modules/inner/index.js': 'module.exports = 2;',
    'node_modules/@scope/used/index.js': 'module.exports = 3;',
    'node_modules/idle/index.js': 'module.exports = 4;',
    'a.test.js': "require('node:test')('a', () => { require('used'); require('@scope/used'); });",
  });
  // Without this, the inner run thinks it is part of ours and reports nothing.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  execFileSync(process.execPath, ['--test'], { cwd: root, env: { ...env, NODE_V8_COVERAGE: join(root, 'cov') }, timeout: 120_000 });
  assert.deepEqual(ask(root, 'used', 'inner', '@scope/used', 'idle', 'scope'), {
    used: 'ran', inner: 'ran', '@scope/used': 'ran', idle: 'not seen', scope: 'not seen',
  });
});

test('Node does not list JSON files, so a package that is only data stays unknown', (t) => {
  const root = folder(t, {
    'package.json': '{"name":"planted"}',
    'node_modules/data/index.json': '[]',
    'node_modules/list/package.json': '{"main":"all.json"}', 'node_modules/list/all.json': '[]',
    'node_modules/idle/index.js': 'module.exports = 4;',
    'a.test.js': "require('node:test')('a', () => { require('data'); require('list'); });",
  });
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  execFileSync(process.execPath, ['--test'], { cwd: root, env: { ...env, NODE_V8_COVERAGE: join(root, 'cov') }, timeout: 120_000 });
  assert.deepEqual(ask(root, 'data', 'list', 'idle'), { data: 'unknown', list: 'unknown', idle: 'not seen' });
});

test("npm's own packages are not the project's", (t) => {
  const root = folder(t);
  writeFileSync(join(root, 'cov/coverage-1.json'), saved('file:///usr/lib/node_modules/npm/node_modules/semver/index.js'));
  writeFileSync(join(root, 'cov/coverage-2.json'), saved(RUNNER, `file://${root}/a.test.js`));
  assert.deepEqual(ask(root, 'semver'), { semver: 'not seen' });
});

test('a folder whose name only starts like the project is not the project', (t) => {
  const root = folder(t);
  writeFileSync(join(root, 'cov/coverage-1.json'), saved(RUNNER, `file://${root}-other/a.test.js`, `file://${root}-other/node_modules/x/i.js`));
  assert.deepEqual(ask(root, 'x'), { x: 'unknown' });
});

test('no files, no folder, or no project file: unknown', (t) => {
  const root = folder(t);
  assert.deepEqual(ask(root, 'x'), { x: 'unknown' });
  assert.deepEqual(touched({ root, coverage: join(root, 'missing'), names: ['x'] }), { x: 'unknown' });
  writeFileSync(join(root, 'cov/coverage-1.json'), saved(RUNNER));
  assert.deepEqual(ask(root, 'x'), { x: 'unknown' });
});

test('another runner is never "not seen", also next to node --test', (t) => {
  const root = folder(t);
  writeFileSync(join(root, 'cov/coverage-1.json'), saved(`${root}/a.spec.js`, `${root}/node_modules/used/i.js`));
  assert.deepEqual(ask(root, 'used', 'idle'), { used: 'ran', idle: 'unknown' });
  writeFileSync(join(root, 'cov/coverage-2.json'), saved(RUNNER, `file://${root}/a.test.js`));
  assert.deepEqual(ask(root, 'used', 'idle'), { used: 'ran', idle: 'unknown' });
});

for (const [what, plant] of Object.entries({
  'broken JSON': (dir) => writeFileSync(join(dir, 'coverage-2.json'), '{"result":['),
  'the wrong shape': (dir) => writeFileSync(join(dir, 'coverage-2.json'), '{"result":{"url":1}}'),
  'an entry without a url': (dir) => writeFileSync(join(dir, 'coverage-2.json'), '{"result":[null]}'),
  'a url that is not one': (dir) => writeFileSync(join(dir, 'coverage-2.json'), saved('file://%', 'file:///%E0%A4%A')),
  'a link': (dir) => symlinkSync(join(dir, 'coverage-1.json'), join(dir, 'coverage-2.json')),
  'a file that is too big': (dir) => writeFileSync(join(dir, 'coverage-2.json'), ' '.repeat(LIMITS.file + 1)),
})) {
  test(`${what}: what was loaded still ran, the rest is unknown`, (t) => {
    const root = folder(t);
    writeFileSync(join(root, 'cov/coverage-1.json'), saved(RUNNER, `file://${root}/a.test.js`, `file://${root}/node_modules/used/i.js`));
    assert.deepEqual(ask(root, 'used', 'idle'), { used: 'ran', idle: 'not seen' });
    plant(join(root, 'cov'));
    assert.deepEqual(ask(root, 'used', 'idle'), { used: 'ran', idle: 'unknown' });
  });
}

test('too many files: unknown', (t) => {
  const root = folder(t);
  for (let i = 0; i <= 3; i++) writeFileSync(join(root, `cov/coverage-${i}.json`), saved(RUNNER, `file://${root}/a.test.js`));
  assert.deepEqual(touched({ root, coverage: join(root, 'cov'), names: ['x'], limits: { ...LIMITS, files: 3 } }), { x: 'unknown' });
  assert.deepEqual(touched({ root, coverage: join(root, 'cov'), names: ['x'], limits: { ...LIMITS, total: 10 } }), { x: 'unknown' });
});

test('Windows paths, spaces, and names that are also object keys', (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, 'cov/coverage-1.json'), saved(RUNNER, 'file:///C:/my%20app/a.test.js', 'file:///C:/my%20app/node_modules/@s/one/i.js', 'C:\\my app\\node_modules\\two\\i.js'));
  const got = touched({ root: 'C:\\my app', coverage: join(dir, 'cov'), names: ['@s/one', 'two', 'three', '__proto__'] });
  assert.deepEqual(Object.entries(got), [['@s/one', 'ran'], ['two', 'ran'], ['three', 'not seen'], ['__proto__', 'not seen']]);
});
