// CommonJS files are valid Node code: the scan must check them, not count them as unparsed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scan } from '../src/engine.mjs';

const EVAL = 'export default (x) => eval(x);\n';
const CJS_EVAL = 'module.exports = (x) => eval(x);\n';

async function run(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-cjs-')));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const r = await scan(dir);
    return { ...r, flagged: [...new Set(r.findings.map((f) => f.file))].sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('CommonJS and ES module files are both checked, each counted once', async () => {
  const files = {
    'return.cjs': `if (process.env.SKIP) return;\n${CJS_EVAL}`,
    'return.js': `if (process.env.SKIP) return;\n${CJS_EVAL}`,
    'octal.js': `const mode = 0755;\n${CJS_EVAL}`,
    'view.jsx': `if (process.env.SKIP) return;\nconst v = <p />;\n${CJS_EVAL}`,
    'await.js': `await Promise.resolve();\n${EVAL}`,
    'plain.mjs': EVAL,
  };
  const r = await run(files);
  assert.equal(r.parseErrors, 0);
  assert.deepEqual(r.crashes, []);
  assert.equal(r.linted, Object.keys(files).length);
  assert.deepEqual(r.flagged, Object.keys(files).sort());
});

test('a file that is neither an ES module nor CommonJS counts as unparsed, once', async () => {
  const r = await run({ 'broken.js': 'const = ;\n', 'broken.cjs': 'const = ;\n', 'return.mjs': 'return;\n', 'fine.js': EVAL });
  assert.equal(r.parseErrors, 3);
  assert.equal(r.linted, 4);
  assert.deepEqual(r.flagged, ['fine.js']);
});
