// The weekly PR links to our feedback page, and the link itself tells us nothing about the repo or its tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';

const LINE = 'Wrong or stuck? [Tell us](https://ringosec.com/feedback). The link carries nothing about this repo.';
const body = (repo, log) => prBody({
  upgrades: [{
    name: 'example-parser', from: ['2.1.0'], to: '2.1.4', verdict: 'unsure', why: 'no search',
    advisories: [{ id: 'GHSA-xxxx-0001', version: '2.1.0', severity: 'HIGH', fixed: '2.1.4', summary: 's', verdict: 'unsure', why: 'no search' }],
  }],
  listed: [], warnings: [],
}, { repo, baseSha: '0123456789abcdef', baseExit: 0, exit: 0, log }).body;

test('one fixed feedback link, the same for every repo and test log', () => {
  for (const text of [body('acme/shop', 'ok 1'), body('other/private', 'secret-output https://ringosec.com/feedback?x=1')]) {
    const lines = text.split('\n').filter((line) => line.includes('](https://ringosec.com'));
    assert.deepEqual(lines, [LINE]);
  }
});

test('the marker select.mjs reads stays last', () => {
  assert.match(body('acme/shop', ''), /Tell us[^\n]*\n\n<!-- ringosec example-parser@2\.1\.4 -->\n$/);
});
