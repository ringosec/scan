// The README's opening names the weekly fix setup, and its fix.yml pins match what `init --fix` writes.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const readme = readFileSync('README.md', 'utf8');

test('`init --fix` comes before the first "## " heading', () => {
  assert.match(readme.split(/^## /m)[0], /ringosec init --fix/);
});

test('every fix.yml commit pinned in the README is the one init writes', () => {
  const ringo = readFileSync('src/init.mjs', 'utf8').match(/^const RINGO = '([0-9a-f]{40})';$/m)?.[1];
  const pins = [...readme.matchAll(/fix\.yml@([^\s`)]+)/g)].map((m) => m[1]);
  assert.ok(ringo && pins.length, 'no RINGO in src/init.mjs, or no fix.yml pin in the README');
  for (const pin of pins) assert.equal(pin, ringo);
});
