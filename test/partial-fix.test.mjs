// One advisory without a usable fix must not hold back the fixes of the others on the same package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prBody } from '../src/fix/body.mjs';
import { select } from '../src/fix/select.mjs';

const advisory = (id, severity, fixed, version = '4.0.0') => ({ package: 'a', version, id, severity, fixed, relation: 'direct', summary: `bad ${id}` });
const pick = (...advisories) => select({ advisories, verdicts: [] });
const ids = (list) => list.map((a) => a.id);

for (const [what, fixed, text] of [['no fix', null, 'no fixed version is published'], ['only a major fix', '5.0.0', 'fixed only in `5.0.0`']]) {
  test(`a critical fixed in 4.0.1 is upgraded next to a low with ${what}, which is listed as still open`, () => {
    const out = pick(advisory('GHSA-crit', 'CRITICAL', '4.0.1'), advisory('GHSA-low', 'LOW', fixed));
    assert.deepEqual([out.listed, out.warnings], [[], []]);
    const [u] = out.upgrades;
    assert.deepEqual([u.to, ids(u.advisories), ids(u.open)], ['4.0.1', ['GHSA-crit'], ['GHSA-low']]);
    const line = prBody(out).body.split('\n').find((l) => l.startsWith('Still open after this upgrade: '));
    assert.equal(line, `Still open after this upgrade: [GHSA-low](https://osv.dev/vulnerability/GHSA-low), LOW, ${text}`);
  });
}

test('the target is the lowest version that fixes every advisory with a fix on this major', () => {
  const [u] = pick(advisory('A', 'LOW', '4.0.3'), advisory('B', 'HIGH', '4.0.1'), advisory('C', 'HIGH', '5.0.0')).upgrades;
  assert.deepEqual([u.to, ids(u.advisories), ids(u.open)], ['4.0.3', ['B', 'A'], ['C']]);
});

test('every open advisory is named, also past ten', () => {
  const open = Array.from({ length: 25 }, (_, i) => advisory(`GHSA-open-${i}`, 'LOW', null));
  const { body } = prBody(pick(advisory('GHSA-crit', 'CRITICAL', '4.0.1'), ...open));
  for (const { id } of open) assert.ok(body.includes(`[${id}]`), id);
});

test('malware that would stay installed is never upgraded around', () => {
  const none = pick(advisory('A', 'HIGH', '4.0.1'), advisory('MAL-1', 'MALWARE', null));
  assert.deepEqual([none.upgrades, none.warnings.map((w) => w.reason)], [[], ['malware-no-fix']]);
  const major = pick(advisory('A', 'HIGH', '4.0.1'), advisory('MAL-1', 'MALWARE', '5.0.0'));
  assert.deepEqual([major.upgrades, major.listed, major.warnings.map((w) => w.reason)], [[], [], ['malware-major']]);
});

test('a partly fixable package that is left out names its open advisories too', () => {
  const out = select({ advisories: [advisory('GHSA-crit', 'CRITICAL', '4.0.1'), advisory('GHSA-low', 'LOW', null)], verdicts: [], cap: 0 });
  assert.equal(out.listed[0].reason, 'cap');
  assert.match(prBody(out).body, /over the limit.*\[GHSA-crit\].*\[GHSA-low\]/);
});
