// A merge queue waits for every required check on the merge_group event. A check that never starts blocks the queue;
// a job skipped by its own `if` counts as passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function written() {
  const dir = mkdtempSync(join(tmpdir(), 'merge-queue-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    mkdirSync(join(dir, '.github'));
    const run = spawnSync(process.execPath, [join(root, 'src/cli.mjs'), 'init'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(join(dir, '.github/workflows/ringosec.yml'), 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const documented = () => readFileSync(join(root, 'docs/commands.md'), 'utf8').match(/```yaml\n(name: new packages\n[\s\S]*?)```/)[1];

/** The events under `on:`, and whether the workflow's only job runs on each. */
function runs(text) {
  const on = text.match(/^on:(.*)\n((?:[ #].*\n)*)/m);
  const events = on[1].trim() ? [on[1].trim()] : [...on[2].matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]);
  const jobs = text.slice(text.indexOf('\njobs:'));
  assert.equal(jobs.match(/^ {2}\w+:$/gm).length, 1);
  const guard = jobs.match(/^ {4}if: github\.event_name (==|!=) '(\w+)'/m);
  return Object.fromEntries(events.map((e) => [e, !guard || (guard[1] === '==') === (e === guard[2])]));
}

test('the scan workflow starts in a merge queue and skips its job there', () => {
  assert.deepEqual(runs(written()), { pull_request: true, push: true, merge_group: false });
});

test('the new packages workflow starts in a merge queue and skips its job there', () => {
  assert.deepEqual(runs(documented()), { pull_request: true, merge_group: false });
});
