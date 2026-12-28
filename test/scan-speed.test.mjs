// What keeps a scan fast, checked by counting work and not by the clock.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import secure from 'eslint-plugin-secure-coding';

// Rule starts and synchronous reads of scanned files, in this thread.
let started = [], reads = [], root = '\0';
for (const { plugins } of [secure.configs.recommended].flat()) {
  for (const rule of Object.values(plugins?.['secure-coding']?.rules ?? {})) {
    const create = rule.create;
    rule.create = function (context) { started.push(context.filename); return create.call(this, context); };
  }
}
const { readFileSync } = fs;
fs.readFileSync = (path, ...rest) => { if (String(path).startsWith(root)) reads.push(String(path)); return readFileSync(path, ...rest); };
syncBuiltinESMExports();
const { scan, workersFor } = await import('../src/engine.mjs');

const EVAL = 'export const run = (x) => eval(x);\n';
async function inRepo(files, use) {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-speed-')));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: root, timeout: 30_000 });
    started = []; reads = [];
    return await use(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('no rule runs on a test file, which is still parsed and counted', () => inRepo(
  { 'a.mjs': EVAL, 'a.test.mjs': EVAL, '__tests__/b.ts': EVAL, 'c.spec.tsx': 'const = ;\n' },
  async (dir) => {
    const r = await scan(dir);
    assert.deepEqual([...new Set(started)], [join(dir, 'a.mjs')]);
    assert.equal(r.linted, 4);
    assert.deepEqual(r.unparsed.map((u) => u.file), ['c.spec.tsx']);
    assert.deepEqual(r.findings.map((f) => f.file), ['a.mjs']);
  },
));

test('a file is not read a second time to look for ESLint comments', () => inRepo({ 'a.mjs': 'export const a = 1;\n' }, async (dir) => {
  await scan(dir);
  assert.deepEqual(reads, []);
}));

test('several workers find what one does, in the same order', () => inRepo(
  {
    ...Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`src/f${i}.mjs`, i % 3 ? 'export const a = 1;\n' : EVAL])),
    'old.js': 'with (a) { eval(b); }\n',
    'typed.js': 'const run = (x: string) => eval(x);\n',
    'broken.ts': 'const = ;\n',
    'config.mjs': `/* eslint secure-coding/no-unsafe-regex: off */\n${EVAL}`,
    'hidden.mjs': `// eslint-disable-next-line\n${EVAL}`,
  },
  async (dir) => {
    const { ms: _, ...one } = await scan(dir, undefined, 1);
    started = [];
    const { ms: __, ...two } = await scan(dir, undefined, 2);
    assert.ok(one.findings.length >= 10);
    assert.deepEqual(two, one);
    // Only the few files of a retry may stay in this thread.
    assert.ok(!started.some((f) => f.includes('/src/')), 'the workers did not do the work');
  },
));

test('a small repo, one core or little memory stays in one thread', () => {
  const GB = 2 ** 30;
  assert.equal(workersFor(99, 8, 16 * GB), 1);
  assert.equal(workersFor(5000, 1, 16 * GB), 1);
  assert.equal(workersFor(5000, 8, 2 * GB), 1);
  assert.equal(workersFor(5000, 4, 16 * GB), 4);
  assert.equal(workersFor(5000, 2, 7 * GB), 2);
});
