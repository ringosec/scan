// What goes into the weekly PR, what is only listed, and why. Pure data in, data out.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const load = async () => (await import('../src/fix/select.mjs')).select;

// One advisory and its verdict, in the shapes of src/advisories.mjs and the reachability filter.
const hit = (name, version, fixed, { id = `GHSA-${name}-${fixed}`, severity = 'HIGH', relation = 'direct', verdict = 'reachable', why = `why ${name}` } = {}) => ({
  advisory: { package: name, version, id, severity, fixed, relation, summary: `bad ${name}` },
  verdict: { pkg: name, version, rule: id, file: 'src/a.js', line: 3, verdict, why, evidence: { fixed } },
});
const input = (hits, extra = {}) => ({ advisories: hits.map((h) => h.advisory), verdicts: hits.map((h) => h.verdict), ...extra });
const run = async (hits, extra) => (await load())(input(hits, extra));
const names = (list) => list.map((e) => e.name);
const reasons = (list) => Object.fromEntries(list.map((e) => [e.name, e.reason]));

test('a reachable advisory becomes an upgrade that carries its evidence', async () => {
  const out = await run([hit('a', '1.0.0', '1.0.1')]);
  assert.deepEqual(out, {
    upgrades: [{
      name: 'a', from: ['1.0.0'], to: '1.0.1', verdict: 'reachable', severity: 'HIGH', direct: true, why: 'why a',
      advisories: [{ id: 'GHSA-a-1.0.1', version: '1.0.0', severity: 'HIGH', fixed: '1.0.1', summary: 'bad a', verdict: 'reachable', why: 'why a', file: 'src/a.js', line: 3, evidence: { fixed: '1.0.1' } }],
    }],
    listed: [],
    warnings: [],
  });
});

test('unsure is taken with its why; unreachable never is', async () => {
  const out = await run([hit('u', '1.0.0', '1.0.1', { verdict: 'unsure', why: 'computed load' }), hit('x', '1.0.0', '1.0.1', { verdict: 'unreachable' })]);
  assert.deepEqual(names(out.upgrades), ['u']);
  assert.equal(out.upgrades[0].verdict, 'unsure');
  assert.equal(out.upgrades[0].why, 'computed load');
  assert.deepEqual([out.listed, out.warnings], [[], []]);
});

test('an advisory with no verdict is unsure, not dropped', async () => {
  const out = (await load())({ advisories: [hit('a', '1.0.0', '1.0.1').advisory], verdicts: [] });
  assert.equal(out.upgrades[0].verdict, 'unsure');
  assert.equal(out.upgrades[0].why, 'no reachability verdict');
});

test('the target fixes every taken advisory, compared as numbers, ignoring unreachable ones', async () => {
  const out = await run([
    hit('a', '1.2.0', '1.9.0'), hit('a', '1.2.0', '1.10.0', { verdict: 'unsure', why: 'second' }),
    hit('a', '1.2.0', '1.11.0', { verdict: 'unreachable' }),
  ]);
  assert.equal(out.upgrades[0].to, '1.10.0');
  assert.equal(out.upgrades[0].verdict, 'reachable');
  assert.equal(out.upgrades[0].why, 'why a');
  assert.equal(out.upgrades[0].advisories.length, 2);
});

test('several installed copies give one entry', async () => {
  const out = await run([hit('a', '1.10.0', '1.10.1'), hit('a', '1.9.0', '1.9.1')]);
  assert.deepEqual(out.upgrades[0].from, ['1.9.0', '1.10.0']);
  assert.equal(out.upgrades[0].to, '1.10.1');
});

test('a prerelease sorts before its release and its parts compare as numbers', async () => {
  const target = async (...fixed) => (await run(fixed.map((f) => hit('a', '2.0.0', f)))).upgrades[0].to;
  assert.equal(await target('2.1.0-rc.1', '2.1.0'), '2.1.0');
  assert.equal(await target('2.1.0-rc.10', '2.1.0-rc.9'), '2.1.0-rc.10');
  assert.equal(await target('2.1.0-rc.1', '2.1.0-beta'), '2.1.0-rc.1');
  assert.equal(await target('2.1.0-rc', '2.1.0-rc.1'), '2.1.0-rc.1');
});

test('no fixed version: listed, unless another advisory of that package has one', async () => {
  const out = await run([hit('a', '1.0.0', null, { id: 'GHSA-none' }), hit('b', '1.0.0', '1.0.1'), hit('b', '1.0.0', null, { id: 'GHSA-none-b' })]);
  assert.deepEqual(out.upgrades.map((u) => [u.name, u.to, u.open.map((a) => a.id)]), [['b', '1.0.1', ['GHSA-none-b']]]);
  assert.deepEqual(reasons(out.listed), { a: 'no-fix' });
  assert.equal(out.listed[0].to, null);
});

test('malware with no fix is a warning; with a fix it is upgraded', async () => {
  const out = await run([
    hit('evil', '1.0.0', null, { id: 'MAL-1', severity: 'MALWARE', verdict: 'unsure' }),
    hit('cross', '1.0.0', null, { id: 'GHSA-cwe506', severity: 'MALWARE', verdict: 'unsure' }),
    hit('mal-only', '1.0.0', null, { id: 'MAL-2', severity: 'UNKNOWN', verdict: 'unsure' }),
    hit('fixed', '1.0.0', '1.0.1', { id: 'MAL-3', severity: 'MALWARE', verdict: 'unsure' }),
  ]);
  assert.deepEqual(names(out.warnings), ['cross', 'evil', 'mal-only']);
  assert.deepEqual(out.warnings.map((w) => w.reason), ['malware-no-fix', 'malware-no-fix', 'malware-no-fix']);
  assert.deepEqual(names(out.upgrades), ['fixed']);
  assert.deepEqual(out.listed, []);
});

test('order: reachable first, then severity, then direct, then name', async () => {
  const out = await run([
    hit('unsure-critical', '1.0.0', '1.0.1', { verdict: 'unsure', severity: 'CRITICAL' }),
    hit('low', '1.0.0', '1.0.1', { severity: 'LOW' }),
    hit('a-transitive', '1.0.0', '1.0.1', { relation: 'transitive' }),
    hit('z-direct', '1.0.0', '1.0.1'),
    hit('b-direct', '1.0.0', '1.0.1'),
  ]);
  assert.deepEqual(names(out.upgrades), ['b-direct', 'z-direct', 'a-transitive', 'low', 'unsure-critical']);
});

test('with a cap of 5 packages, the rest are listed; packages that cannot be taken use no slot', async () => {
  const hits = ['g', 'f', 'e', 'd', 'c', 'b'].map((n) => hit(n, '1.0.0', '1.0.1'));
  const out = await run([hit('a', '1.0.0', '2.0.0'), ...hits], { cap: 5 });
  assert.deepEqual(names(out.upgrades), ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(reasons(out.listed), { a: 'major', g: 'cap' });
});

test('major and 0.x minor bumps are listed; 0.x patches and prerelease to release are not', async () => {
  const out = await run([
    hit('major', '4.2.0', '5.0.0'),
    hit('zero-minor', '0.2.9', '0.3.0'),
    hit('zero-major', '0.9.0', '1.0.0'),
    hit('two-copies', '3.0.0', '3.0.1'), hit('two-copies', '4.0.0', '4.0.1'),
    hit('zero-patch', '0.2.1', '0.2.10'),
    hit('pre', '1.0.0-rc.1', '1.0.0'),
  ]);
  assert.deepEqual(reasons(out.listed), { major: 'major', 'zero-minor': 'major', 'zero-major': 'major', 'two-copies': 'other-major' });
  assert.equal(out.listed.find((e) => e.name === 'major').to, '5.0.0');
  assert.deepEqual(names(out.upgrades), ['pre', 'two-copies', 'zero-patch']);
});

test('below 0.1.0 every release is a major one, as in npm: ^0.0.3 allows only 0.0.3', async () => {
  const { isMajor, line } = await import('../src/fix/select.mjs');
  assert.deepEqual([['0.0.3', '0.0.4'], ['0.0.3', '0.1.0'], ['0.0.3-rc.1', '0.0.3'], ['0.1.3', '0.1.4'], ['0.10.3', '0.10.4'], ['1.0.3', '1.0.4']].map(([from, to]) => isMajor(from, to)),
    [true, true, false, false, false, false]);
  assert.deepEqual(['0.0.3', '0.0.3-rc.1', '0.1.3', '0.10.3', '1.0.3'].map(line), ['0.0.3', '0.0.3', '0.1', '0.10', '1']);

  const hits = [hit('zero-zero', '0.0.3', '0.0.4'), hit('zero-one', '0.1.3', '0.1.4')];
  const weekly = await run(hits);
  assert.deepEqual([names(weekly.upgrades), reasons(weekly.listed)], [['zero-one'], { 'zero-zero': 'major' }]);
  const major = await run(hits, { major: true });
  assert.deepEqual([names(major.upgrades), reasons(major.listed)], [['zero-zero'], { 'zero-one': 'weekly' }]);
});

test('a closed marker blocks the same name@target only', async () => {
  const hits = [hit('@scope/a', '1.0.0', '1.0.1'), hit('b', '1.0.0', '1.0.2'), hit('c', '1.0.0', '1.0.10')];
  const out = await run(hits, { closed: ['text\n<!-- ringosec @scope/a@1.0.1 b@1.0.1 -->', '<!-- ringosec c@1.0.1 -->'] });
  assert.deepEqual(reasons(out.listed), { '@scope/a': 'closed' });
  assert.deepEqual(names(out.upgrades), ['b', 'c']);
});

test('only the last marker of a body counts, so quoted text above it cannot block', async () => {
  const out = await run([hit('a', '1.0.0', '1.0.1')], { closed: ['```\n<!-- ringosec a@1.0.1 -->\n```\n<!-- ringosec z@9.9.9 -->'] });
  assert.deepEqual(names(out.upgrades), ['a']);
});

test('the same input in any order gives the same output, and is not changed', async () => {
  const hits = [
    hit('a', '1.0.0', '1.0.1', { id: 'GHSA-2' }), hit('a', '1.0.0', '1.0.2', { id: 'GHSA-1' }), hit('a', '1.1.0', '1.1.1'),
    hit('b', '1.0.0', '2.0.0'), hit('c', '1.0.0', null), hit('d', '1.0.0', null, { id: 'MAL-9', severity: 'MALWARE' }),
    ...['e', 'f', 'g', 'h', 'i'].map((n) => hit(n, '1.0.0', '1.0.1')),
  ];
  const given = input(hits, { closed: ['<!-- ringosec e@1.0.1 -->', '<!-- ringosec f@1.0.1 -->'] });
  const before = structuredClone(given);
  const select = await load();
  const reversed = { advisories: given.advisories.toReversed(), verdicts: given.verdicts.toReversed(), closed: given.closed.toReversed() };
  assert.equal(JSON.stringify(select(reversed)), JSON.stringify(select(given)));
  assert.equal(JSON.stringify(select(given)), JSON.stringify(select(given)));
  assert.deepEqual(given, before);
});
