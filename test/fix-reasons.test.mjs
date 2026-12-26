// The PR says what fixes a package it leaves alone, and calls malware malware.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prBody } from '../src/fix/body.mjs';
import { select } from '../src/fix/select.mjs';

const hit = (id, severity, fixed) => ({ package: 'pkg', version: '1.0.0', id, severity, fixed, relation: 'direct', summary: 's' });
const run = (...advisories) => {
  const out = select({ advisories, verdicts: [] });
  assert.deepEqual(out.upgrades, []);
  return { warnings: out.warnings.length, line: prBody(out, {}).body.split('\n').find((l) => l.startsWith('- ') && l.includes('`pkg`')) };
};

test('critical fixed in a major, low with no fix: the version that fixes it, and that the rest has none', () => {
  const { warnings, line } = run(hit('GHSA-a', 'CRITICAL', '2.0.0'), hit('GHSA-b', 'LOW', null));
  assert.equal(warnings, 0);
  assert.match(line, /`1\.0\.0` → `2\.0\.0`, CRITICAL: a major version .*Some of these advisories have no fixed version yet\./);
  assert.doesNotMatch(line, /no fixed version is published/);
});

test('malware fixed in a major, low with no fix: a warning that says both', () => {
  const { warnings, line } = run(hit('MAL-1', 'MALWARE', '2.0.0'), hit('GHSA-b', 'LOW', null));
  assert.equal(warnings, 1);
  assert.match(line, /^- \*\*Warning:\*\* `pkg` `1\.0\.0` → `2\.0\.0`, MALWARE: a malware advisory, fixed only in a major .*Some of these/);
});

test('malware fixed only in a major: a warning, called malware', () => {
  const { warnings, line } = run(hit('MAL-1', 'MALWARE', '2.0.0'));
  assert.equal(warnings, 1);
  assert.match(line, /^- \*\*Warning:\*\* .*malware advisory/);
  assert.doesNotMatch(line, /no fixed version/);
});

test('malware with no fix stays without a target, whatever else has one', () => {
  const { warnings, line } = run(hit('MAL-1', 'MALWARE', null), hit('GHSA-b', 'HIGH', '2.0.0'));
  assert.equal(warnings, 1);
  assert.match(line, /`1\.0\.0`, MALWARE: a malware advisory, and no fixed version is published\./);
});

test('no fix at all, and an ordinary major: as before, and no warning', () => {
  const none = run(hit('GHSA-a', 'HIGH', null), hit('GHSA-b', 'LOW', null));
  assert.equal(none.warnings, 0);
  assert.match(none.line, /`1\.0\.0`, HIGH: no fixed version is published\./);
  const major = run(hit('GHSA-a', 'HIGH', '2.0.0'));
  assert.equal(major.warnings, 0);
  assert.match(major.line, /→ `2\.0\.0`, HIGH: a major version \(or 0\.x minor\) change\. \[/);
});
