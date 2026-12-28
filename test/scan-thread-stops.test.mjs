// A scan thread that stops (for example out of memory) must not cost findings, or fail the whole scan.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import threads from 'node:worker_threads';
import secure from 'eslint-plugin-secure-coding';

// Breaks every rule start in this thread, not in the scan threads: they load their own copy.
let broken = false;
for (const { plugins } of [secure.configs.recommended].flat()) {
  for (const rule of Object.values(plugins?.['secure-coding']?.rules ?? {})) {
    const create = rule.create;
    rule.create = function (context) { if (broken) throw new Error('broken here'); return create.call(this, context); };
  }
}
const { Worker } = threads;
const use = (Kind) => { threads.Worker = Kind; syncBuiltinESMExports(); };
const { scan } = await import('../src/engine.mjs');

let made = 0;
// The first thread ends when it gets its second batch. The others go on.
class FirstExits extends Worker {
  first = made++ === 0;
  batches = 0;
  postMessage(batch) { return this.first && this.batches++ ? void this.terminate() : super.postMessage(batch); }
}
// Every thread really runs out of memory while it loads ESLint.
class NoMemory extends Worker {
  constructor(url, options) { super(url, { ...options, resourceLimits: { maxOldGenerationSizeMb: 8 } }); made++; }
}

let dir, one;
before(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-stops-')));
  for (let i = 0; i < 260; i++) writeFileSync(join(dir, `f${i}.mjs`), i % 3 ? 'export const a = 1;\n' : 'export const run = (x) => eval(x);\n');
  for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
  one = await scan(dir, undefined, 1);
  delete one.ms;
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function scanWith(Kind) {
  const lines = [], { error } = console;
  console.error = (line) => lines.push(line);
  made = 0;
  use(Kind);
  try {
    const { ms: _, ...result } = await scan(dir, undefined, 2);
    return { result, lines };
  } finally {
    use(Worker);
    console.error = error;
  }
}

for (const [what, Kind] of [['one thread exits in the middle', FirstExits], ['every thread runs out of memory', NoMemory]]) {
  test(`${what}: the same findings, each once, and one line in the log`, async () => {
    const { result, lines } = await scanWith(Kind);
    assert.equal(made, 2, 'the scan did not use threads');
    assert.ok(one.findings.length >= 80);
    assert.deepEqual(result, one);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /^ringosec: a scan thread stopped \(.+\), so \d+ files were checked without it$/);
  });
}

test('no line in the log when no thread stops', async () => {
  const { result, lines } = await scanWith(Worker);
  assert.deepEqual(result, one);
  assert.deepEqual(lines, []);
});

test('the scan still fails when this thread cannot check the files either', async () => {
  broken = true;
  try { await assert.rejects(scanWith(NoMemory), /scan linted 0 of 260 files/); }
  finally { broken = false; }
});
