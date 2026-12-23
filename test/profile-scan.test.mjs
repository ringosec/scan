// scripts/profile-scan.mjs: exit status says whether the measured parts explain the run.
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const run = (min) => spawnSync('node', ['scripts/profile-scan.mjs', 'example', '--min', min], { encoding: 'utf8' });

test('profile-scan exits 1 when the parts explain too little, 0 when they explain enough', () => {
  const short = run('101');
  assert.equal(short.status, 1, short.stderr);
  const ok = run('0');
  assert.equal(ok.status, 0, ok.stderr);
  // The stats hook reached the engine: parse and rule times were collected.
  assert.match(ok.stdout, /^ {2}rules \([1-9]\d*\)/m);
});
