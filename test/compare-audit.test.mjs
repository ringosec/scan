// scripts/compare-audit.mjs: does the scan miss an advisory that npm audit finds? Saved output of both tools, no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareAudit, report } from '../scripts/compare-audit.mjs';

const A = 'GHSA-aaaa-aaaa-aaaa';
const B = 'GHSA-bbbb-bbbb-bbbb';
const lock = { packages: {
  '': {},
  'node_modules/left': { version: '1.0.0' },
  'node_modules/up/node_modules/left': { version: '2.0.0' },
  'node_modules/up': { version: '3.0.0' },
} };
const via = (id, range = '<2.0.0') => ({ name: 'left', url: `https://github.com/advisories/${id}`, range });
const audit = (...list) => ({ auditReportVersion: 2, vulnerabilities: {
  left: { name: 'left', via: list, nodes: ['node_modules/left', 'node_modules/up/node_modules/left'] },
  // A parent package: npm lists it, but it has no advisory of its own.
  up: { name: 'up', via: ['left'], nodes: ['node_modules/up'] },
} });
const scan = (...ids) => ({ dependencies: { ran: true, advisories: ids.map((id) => ({ package: 'left', version: '1.0.0', id })) } });
const none = async () => ({});

test('two equal lists exit 0, and parent packages and versions out of range are not counted', async () => {
  const result = await compareAudit(audit(via(A)), scan(A), lock, none);
  assert.deepEqual([result.both.length, result.npm, result.ringo], [1, [], []]);
  assert.equal(report([result]).exit, 0);
});

test('an advisory only npm audit has exits 1 and is named', async () => {
  const result = await compareAudit(audit(via(A), via(B)), scan(A), lock, none);
  const { exit, text } = report([result]);
  assert.equal(exit, 1);
  assert.match(text, /left@1\.0\.0 GHSA-bbbb-bbbb-bbbb/);
  assert.match(text, /both 1, only npm audit 1, only Ringo 0/);
});

test('the same advisory missed for one of two installed versions is still a miss', async () => {
  const result = await compareAudit(audit(via(A, '<3.0.0')), scan(A), lock, none);
  assert.deepEqual(result.npm.map((x) => x.version), ['2.0.0']);
});

test('the same advisory under a CVE alias counts as found', async () => {
  const record = async (id) => (id === A ? { aliases: ['CVE-2026-1'] } : {});
  const result = await compareAudit(audit(via(A)), scan('CVE-2026-1'), lock, record);
  assert.deepEqual([result.both.length, result.npm, result.ringo], [1, [], []]);
});

test('a withdrawn record is given as the reason', async () => {
  const result = await compareAudit(audit(via(A)), scan(), lock, async () => ({ withdrawn: '2026-01-02T00:00:00Z' }));
  assert.match(report([result]).text, /withdrawn 2026-01-02/);
});

test('a check that did not run is an error, not a clean result', async () => {
  await assert.rejects(compareAudit({ error: { summary: 'offline' } }, scan(), lock, none), /npm audit/);
  await assert.rejects(compareAudit(audit(), { dependencies: { ran: false } }, lock, none), /ringosec/);
});
