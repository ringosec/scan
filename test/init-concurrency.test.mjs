// The scan workflow that `ringosec init` writes: a second push to a pull request stops the first scan, a push to main never does.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the scan workflow has one group per workflow and ref, and cancels only for pull_request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'init-group-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: dir });
    writeFileSync(join(dir, 'package.json'), '{}');
    execFileSync('node', [resolve('src/cli.mjs'), 'init', dir], { stdio: 'pipe' });
    const text = readFileSync(join(dir, '.github/workflows/ringosec.yml'), 'utf8');
    // At the top level, so it holds for every job, one added for a second folder included.
    const block = /^concurrency:\n((?: +.*\n)+)/m.exec(text)?.[1];
    assert.ok(block, text);
    assert.match(block, /^ {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}$/m);
    assert.match(block, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
