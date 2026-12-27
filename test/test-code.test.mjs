// Attack strings in a repo's own tests and copied third-party code are not the repo's mistakes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { listFiles, scan } from '../src/engine.mjs';

const BAD = "import { exec } from 'node:child_process';\nexport const run = (req) => { exec('ping ' + req.query.host); eval(req.body.code); };\n";

async function inRepo(files, use) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-tests-')));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    for (const args of [['init', '-q'], ['add', '-A', '-f']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('test files are quiet, files that only look like tests are not', () => inRepo({
  'src/a.test.mjs': BAD, 'src/b.spec.js': BAD, 'src/__tests__/c.mjs': BAD, 'src/latest.mjs': BAD, 'src/test.mjs': BAD, 'tests/helper.mjs': BAD,
}, async (dir) => {
  const { findings } = await scan(dir);
  assert.deepEqual([...new Set(findings.map((f) => f.file))].sort(), ['src/latest.mjs', 'src/test.mjs', 'tests/helper.mjs']);
}));

test('vendored code and test-files are skipped, and the folders are named', () => inRepo({
  'a.mjs': 'export const a = 1;\n', 'vendor/lib/x.js': BAD, 'web/package.json': '{}', 'web/vendored/y.js': BAD, 'packages/p/test-files/z.js': BAD, 'src/vendors/w.mjs': BAD,
}, async (dir) => {
  const { files, skipped, folders } = listFiles(dir);
  assert.deepEqual(files.sort(), ['a.mjs', 'src/vendors/w.mjs']);
  assert.equal(skipped, 3);
  assert.deepEqual(folders, ['packages/p/test-files/', 'vendor/', 'web/vendored/']);
}));

test("the repo's own code in a folder named vendor is scanned", () => inRepo({
  'src/vendor/orders.js': BAD, 'app/vendor/page.js': BAD, 'app/vendored/list.js': BAD,
  'vendor/lib.js': BAD, 'packages/a/package.json': '{}', 'packages/a/vendor/lib.js': BAD,
}, async (dir) => {
  const { files, folders } = listFiles(dir);
  assert.deepEqual(files.sort(), ['app/vendor/page.js', 'app/vendored/list.js', 'src/vendor/orders.js']);
  assert.deepEqual(folders, ['packages/a/vendor/', 'vendor/']);
  // Scanning one folder does not turn its own vendor folder into the one at the root of the repo.
  assert.deepEqual(listFiles(join(dir, 'app')).files.sort(), ['vendor/page.js', 'vendored/list.js']);
  const { findings } = await scan(dir);
  assert.deepEqual([...new Set(findings.map((f) => f.file))].sort(), ['app/vendor/page.js', 'app/vendored/list.js', 'src/vendor/orders.js']);
}));
