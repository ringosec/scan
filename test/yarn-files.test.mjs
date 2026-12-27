// Yarn's own committed files, and minified .cjs and .mjs, are left out of the scan and counted, not reported as the owner's code.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const BAD = 'const run = (input) => eval(input);\nrun(process.argv[2]);\n';

function scan(file) {
  const dir = mkdtempSync(join(tmpdir(), 'yarn-files-'));
  made.push(dir);
  for (const [name, body] of [['a.js', 'export const a = 1;\n'], [file, BAD]]) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-Af'], { cwd: dir });
  return spawnSync('node', [resolve('src/cli.mjs'), 'scan', '.'], { cwd: dir, encoding: 'utf8', timeout: 60_000 }).stdout;
}

for (const file of ['.yarn/releases/yarn-4.9.2.cjs', '.yarn/plugins/@yarnpkg/plugin-x.cjs', '.yarn/sdks/eslint/lib/api.js', '.pnp.cjs', '.pnp.loader.mjs',
  'web/.yarn/releases/yarn-4.9.2.cjs', 'web/.pnp.cjs', 'vendor/lib.min.cjs', 'vendor/lib.min.mjs']) {
  test(`${file}: skipped and counted`, () => {
    const out = scan(file);
    assert.match(out, /\b0 findings in 1 file\b/, out);
    assert.match(out, /1 build output, copied code or fixture file skipped/, out);
  });
}
for (const file of ['src/yarn-4.9.2.cjs', 'src/yarn/releases/yarn.cjs', 'src/pnp.cjs', 'src/admin.cjs']) {
  test(`${file}: still scanned`, () => assert.match(scan(file), /\b1 finding in 2 files\b/));
}
