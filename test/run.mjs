// R6/R7: the bundled Action on example gives exactly one annotation, twice the same.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const run = () => {
  const out = join(mkdtempSync(join(tmpdir(), 'scan-')), 'out');
  const stdout = execFileSync('node', ['dist/index.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_PATH: '', 'INPUT_PATH': 'example', 'INPUT_FAIL-ON': 'none', GITHUB_OUTPUT: out },
  });
  const sarif = JSON.parse(readFileSync(readFileSync(out, 'utf8').match(/^sarif=(.*)$/m)[1], 'utf8'));
  return { notes: stdout.split('\n').filter((l) => l.startsWith('::warning ')), sarif };
};

// GitHub runners no longer carry Node 20.
assert.match(readFileSync('action.yml', 'utf8'), /^\s*using: node24$/m, 'the Action runs on Node 24');

const a = run(), b = run();
assert.equal(a.notes.length, 1, `want 1 annotation, got:\n${a.notes.join('\n')}`);
assert.match(a.notes[0], /^::warning file=example\/finding\.js,line=1,title=/);
assert.equal(a.sarif.runs[0].results.length, 1);
assert.deepEqual(a, b, 'same commit, same output');

// R4: fail-on=finding exits 1.
assert.throws(() => execFileSync('node', ['dist/index.mjs'], {
  stdio: 'ignore', env: { ...process.env, GITHUB_EVENT_PATH: '', 'INPUT_PATH': 'example', 'INPUT_FAIL-ON': 'finding', GITHUB_OUTPUT: '/dev/null' },
}));

console.log('ok: 1 annotation, deterministic, fail-on works');
