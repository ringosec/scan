// One order for versions everywhere, by npm's rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { olderCopies } from '../src/fix/resolve.mjs';
import { compare } from '../src/fix/select.mjs';

const older = (version, target) => olderCopies({ 'node_modules/a': { version } }, 'a', target).length === 1;

test('versions sort by npm\'s rules, also for the copies the fix looks at', () => {
  const inOrder = ['1.0.0-Beta', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-alpha10', '1.0.0-alpha2', '1.0.0-beta',
    '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.2.0', '1.10.0'];
  for (const [i, a] of inOrder.entries()) {
    for (const [j, b] of inOrder.entries()) {
      assert.equal(Math.sign(compare(a, b)), Math.sign(i - j), `${a} and ${b}`);
      assert.equal(older(a, b), i < j, `${a} below ${b}`);
    }
  }
});

test('build text does not count', () => {
  assert.equal(compare('1.0.0+a-1', '1.0.0+b'), 0);
  assert.equal(older('1.0.0+a', '1.0.0+b'), false);
  assert.equal(older('1.0.0-rc.1+b', '1.0.0+a'), true);
});

test('there is one such function', () => {
  const src = new URL('../src/', import.meta.url);
  const own = readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.mjs')
    && /function compare\w*\(/.test(readFileSync(new URL(f, src), 'utf8')));
  assert.deepEqual(own, ['fix/select.mjs']);
});
