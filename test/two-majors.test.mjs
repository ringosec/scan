// A package installed in two majors: one major goes in the PR, the other is listed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { select } from '../src/fix/select.mjs';
import { prBody } from '../src/fix/body.mjs';

const adv = (version, fixed, { severity = 'HIGH', relation = 'transitive', id = `GHSA-${version}` } = {}) =>
  ({ package: 'two', version, id, severity, fixed, relation, summary: 'bad two' });
const run = (advisories, extra) => select({ advisories, verdicts: [], ...extra });
const brief = (list) => list.map((p) => [p.from.join(), p.to, p.direct, p.reason]);

test('both majors fixable: the most severe one is upgraded, the other is listed', () => {
  const out = run([adv('3.0.4', '3.0.5'), adv('9.0.3', '9.0.4', { severity: 'CRITICAL' })]);
  assert.deepEqual(brief(out.upgrades), [['9.0.3', '9.0.4', false, undefined]]);
  assert.deepEqual(brief(out.listed), [['3.0.4', '3.0.5', false, 'other-major']]);
});

test('only one major fixable: it is upgraded even when the other is more severe', () => {
  const noFix = run([adv('3.0.4', '3.0.5'), adv('9.0.3', null, { severity: 'CRITICAL' })]);
  assert.deepEqual(brief(noFix.upgrades), [['3.0.4', '3.0.5', false, undefined]]);
  assert.deepEqual(brief(noFix.listed), [['9.0.3', null, false, 'no-fix']]);

  const major = run([adv('3.0.4', '4.0.0', { severity: 'CRITICAL' }), adv('9.0.3', '9.0.4')]);
  assert.deepEqual(brief(major.upgrades), [['9.0.3', '9.0.4', false, undefined]]);
  assert.deepEqual(brief(major.listed), [['3.0.4', '4.0.0', false, 'major']]);
});

test('malware without a fix on one major still warns', () => {
  const out = run([adv('3.0.4', '3.0.5'), adv('9.0.3', null, { id: 'MAL-1', severity: 'MALWARE' })]);
  assert.deepEqual(brief(out.warnings), [['9.0.3', null, false, 'malware-no-fix']]);
  assert.deepEqual(brief(out.upgrades), [['3.0.4', '3.0.5', false, undefined]]);
});

test('direct is read from the chosen major only', () => {
  const out = run([adv('3.0.4', '3.0.5', { severity: 'CRITICAL' }), adv('9.0.3', '9.0.4', { relation: 'direct' })]);
  assert.deepEqual(brief(out.upgrades), [['3.0.4', '3.0.5', false, undefined]]);
  assert.deepEqual(brief(out.listed), [['9.0.3', '9.0.4', true, 'other-major']]);
});

test('0.x minors are separate lines', () => {
  const out = run([adv('0.2.1', '0.2.2'), adv('0.3.1', '0.3.2')]);
  assert.equal(out.upgrades.length, 1);
  assert.deepEqual(out.listed.map((p) => p.reason), ['other-major']);
});

test('the PR body names the copy left behind', () => {
  const { body } = prBody(run([adv('3.0.4', '3.0.5'), adv('9.0.3', '9.0.4', { severity: 'CRITICAL' })]), {});
  const rest = body.slice(body.indexOf('## Not in this PR'));
  assert.match(rest, /`two` `3\.0\.4` → `3\.0\.5`, HIGH: another major version of this package is also installed/);
});
