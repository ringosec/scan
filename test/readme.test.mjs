// The README's opening names the weekly fix setup, its fix.yml pins match what `init --fix` writes, and it says when GitHub stops the weekly run.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BRANCH } from '../src/fix/open.mjs';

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

test('the weekly fix section says GitHub can stop it in a quiet public repository', () => {
  const section = readme.split(/^## /m).find((s) => s.startsWith('Weekly fix PR'));
  assert.match(section, /public repository[^.]*60 days[\s\S]*Actions tab[\s\S]*https:\/\/docs\.github\.com\//);
});

test('"Turn it off" names the file `init --fix` writes and the branch the PR comes from', () => {
  const section = readme.split(/^##+ /m).find((s) => s.startsWith('Turn it off'));
  assert.ok(section, 'no "Turn it off" section in the README');
  const file = readFileSync('src/init.mjs', 'utf8').match(/^const FIX = \{\n  file: '([^']+)',$/m)?.[1];
  assert.ok(file, 'no FIX.file in src/init.mjs');
  assert.ok(section.includes(`\`${file}\``), `the section does not name ${file}`);
  assert.ok(section.includes(`\`${BRANCH}\``), `the section does not name ${BRANCH}`);
});
