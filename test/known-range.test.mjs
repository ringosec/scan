// OSV's lookup ignores last_known_affected_version_range, so it also returns versions past that limit.
import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupAdvisories } from '../src/advisories.mjs';

const entry = (events, limit) => ({
  package: { ecosystem: 'npm', name: 'dep' }, ranges: [{ type: 'SEMVER', events }],
  ...(limit && { database_specific: { last_known_affected_version_range: limit } }),
});

async function reported(affected, version) {
  const server = createServer((req, res) => res.end(JSON.stringify(req.url === '/v1/querybatch'
    ? { results: [{ vulns: [{ id: 'GHSA-a' }] }] } : { id: 'GHSA-a', affected })));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return (await lookupAdvisories([{ name: 'dep', version }], `http://127.0.0.1:${server.address().port}`)).length === 1;
  } finally { server.close(); }
}

// The shape of GHSA-hf59-9xwc-2g4p: one range per major version, the older one without a fix.
const twoMajors = [entry([{ introduced: '4.4.6' }, { fixed: '4.6.4' }]), entry([{ introduced: '3.21.6' }], '< 4.0.0')];

test('a version past the last known affected one is not reported', async () => {
  assert.equal(await reported(twoMajors, '4.4.2'), false);
  assert.equal(await reported([entry([{ introduced: '0' }], '<= 1.2.0')], '1.2.1'), false);
});

test('a version inside any range is reported', async () => {
  for (const v of ['3.21.7', '4.0.0-rc.1', '4.5.0']) assert.equal(await reported(twoMajors, v), true, v);
  assert.equal(await reported([entry([{ introduced: '0' }], '<= 1.2.0')], '1.2.0'), true);
});

test('a limit we cannot read never hides an advisory', async () => {
  for (const limit of ['4.x', '< next', '']) assert.equal(await reported([entry([{ introduced: '0' }], limit)], '9.0.0'), true, limit);
  const listed = { ...entry([{ introduced: '0' }], '< 4.0.0'), versions: ['9.0.0'] };
  assert.equal(await reported([listed], '9.0.0'), true);
  assert.equal(await reported([], '9.0.0'), true);
});
