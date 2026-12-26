// "Not in this PR" names the most serious packages first, and says what it hides.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prBody } from '../src/fix/body.mjs';

const advisory = (severity) => ({ id: 'GHSA-aaaa-bbbb-cccc', severity, version: '1.0.0', fixed: '2.0.0', summary: 's', verdict: 'unsure', why: 'no reachability verdict' });
const left = (name, severity, reason, over) => ({
  name, from: ['1.0.0'], to: '2.0.0', verdict: 'unsure', why: 'no reachability verdict', severity, advisories: [advisory(severity)], reason, ...over,
});
const lows = Array.from({ length: 40 }, (_, i) => left(`low-${String(i).padStart(2, '0')}`, 'LOW', 'major'));
const lines = (listed, { warnings = [], run } = {}) => {
  const { body } = prBody({ upgrades: [], listed, warnings }, run);
  return body.split(/^## Not in this (?:PR|merge request)\n/m)[1].split('\n\n')[0].split('\n');
};
const names = (list) => list.map((l) => /`([^`]+)`/.exec(l)?.[1]);

test('a critical upgrade that failed its tests is named first, with 40 low ones behind it', () => {
  const failed = left('failed', 'CRITICAL', 'the tests fail with it');
  for (const run of [undefined, { projectUrl: 'https://gitlab.com/o/r' }]) {
    const out = lines([...lows, failed], { run });
    assert.match(out[0], /^- `failed` `1\.0\.0` → `2\.0\.0`, CRITICAL: `the tests fail with it`/);
    assert.equal(out.length, 31);
  }
});

test('by severity, then tried before never tried, then by name', () => {
  assert.deepEqual(names(lines([
    left('b-major', 'HIGH', 'major'), left('low', 'LOW', 'the tests fail with it'), left('a-major', 'HIGH', 'no-fix'),
    left('z-tried', 'HIGH', 'peer dependency conflict (ERESOLVE)'), left('critical', 'CRITICAL', 'cap'),
  ])), ['critical', 'z-tried', 'a-major', 'b-major', 'low']);
});

test('an advisory that no upgrade fixes counts too', () => {
  const out = lines([left('high', 'HIGH', 'major'), left('partly', 'LOW', 'major', { open: [advisory('CRITICAL')] })]);
  assert.deepEqual(names(out), ['partly', 'high']);
  assert.match(out[0], /, CRITICAL: /);
});

test('malware warnings stay first', () => {
  const out = lines([left('critical', 'CRITICAL', 'major')], { warnings: [left('evil', 'MALWARE', 'malware-no-fix', { to: null })] });
  assert.match(out[0], /^- \*\*Warning:\*\* `evil` `1\.0\.0`, MALWARE: a malware advisory/);
  assert.deepEqual(names(out), ['evil', 'critical']);
});

test('the last line says how serious the hidden ones are', () => {
  const highs = Array.from({ length: 31 }, (_, i) => left(`high-${String(i).padStart(2, '0')}`, 'HIGH', 'major'));
  assert.equal(lines([...lows, ...highs]).at(-1), '- and 41 more packages, the most serious HIGH');
  assert.equal(lines(lows).at(-1), '- and 10 more packages, the most serious LOW');
});

test('an item without a severity stays as it was, after the others', () => {
  const bare = { name: 'bare', target: '2.0.0', reason: 'gone' };
  assert.deepEqual(lines([bare, lows[0]]).at(-1), '- `bare` → `2.0.0`: `gone`');
  assert.equal(lines(Array.from({ length: 31 }, (_, i) => ({ ...bare, name: `bare-${i}` }))).at(-1), '- and 1 more packages');
});

test('the order of the input changes nothing, and neither does the list change the marker', () => {
  const upgrades = [{ name: 'up', from: ['1.0.0'], to: '1.0.1', before: ['1.0.0'], verdict: 'unsure', why: 'w', severity: 'HIGH', advisories: [advisory('HIGH')], remaining: [] }];
  const listed = [...lows, left('failed', 'CRITICAL', 'the tests fail with it'), left('failed', 'CRITICAL', 'major', { from: ['3.0.0'], to: '4.0.0' })];
  const before = structuredClone(listed);
  const { body } = prBody({ upgrades, listed, warnings: [] });
  assert.equal(prBody({ upgrades, listed: listed.toReversed(), warnings: [] }).body, body);
  assert.match(body, /<!-- ringosec up@1\.0\.1 -->\n$/);
  assert.deepEqual(listed, before);
});
