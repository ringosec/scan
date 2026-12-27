// The install check picks the version npm would pick, for every way npm lets you write a range.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupAdvisories } from '../src/advisories.mjs';
import { decide } from '../src/hook/decide.mjs';
import { parse } from '../src/hook/parse.mjs';
import { resolveVersion } from '../src/hook/registry.mjs';
import { startStub } from './stub.mjs';

const LISTED = ['0.9.0', '1.0.0', '1.9.9', '1.10.0', '2.0.0', '2.1.0', '3.0.0-rc.1'];
const pick = (spec, latest = '2.0.0') => resolveVersion(
  { 'dist-tags': { latest }, versions: Object.fromEntries(LISTED.map((v) => [v, {}])) }, spec);

test('ranges give the version npm picks', () => {
  const cases = {
    // latest when it fits, else the highest that fits
    '>=1': '2.0.0', '>= 1': '2.0.0', '>2.0.0': '2.1.0', '>2': null, '>1': '2.0.0', '<2': '1.10.0', '<=1': '1.10.0', '<=1.9': '1.9.9',
    '>=1 <2': '1.10.0', '>=1.0.0 <1.10.0': '1.9.9', '^1 <1.10': '1.9.9', '>=2.1 <2': null,
    '^1 || ^2': '2.0.0', '^0.9||~1.9.0': '1.9.9', '<1 || 1.0.0': '1.0.0', '>5 || 1.x': '1.10.0', '^1 ||': '2.0.0',
    '1.0.0 - 1.9.9': '1.9.9', '1 - 1.9': '1.9.9', '0.9 - 2': '2.0.0', '1.0.0 - 1.9.9 || 2.1.0': '2.1.0',
    '^x.1': '2.0.0', '~1.x.3': '1.10.0',
    '>*': null, '>=*': '2.0.0', '=1.9.9': '1.9.9', '~>1.9': '1.9.9',
  };
  for (const [spec, want] of Object.entries(cases)) assert.equal(pick(spec), want, spec);
  assert.equal(pick('>=2', '1.0.0'), '2.1.0', 'no prerelease');
});

test('a range with a part that cannot be read is not resolved', () => {
  for (const spec of ['>=1 nope', '1.x.3', '*.1', '^1 || <script>', '>=1.0.0-rc.1', '1 -2', '>=1.2.3.4', '^1 - 2', `>=1${' '.repeat(300)}`]) {
    assert.equal(pick(spec), null, spec.slice(0, 30));
  }
});

let stub;
before(async () => {
  stub = await startStub({
    packages: { picked: { versions: { '1.0.0': {}, '1.5.0': {}, '2.0.0': {} } } },
    vulns: [{ id: 'MAL-0000-7', name: 'picked', versions: ['2.0.0'] }],
  });
});
after(() => stub.close());
const install = (spec) => decide(parse(`npm i "picked@${spec}"`, process.cwd()),
  { registryUrl: stub.url, lookup: (p, o) => lookupAdvisories(p, stub.url, o) });

test('malware picked through any kind of range is blocked, and a range that avoids it is not', async () => {
  for (const spec of ['>=1', '^1 || ^2', '1.0.0 - 2.0.0', '>1 <3']) {
    const out = await install(spec);
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', spec);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /picked@2\.0\.0 is reported as malicious/);
  }
  assert.equal(await install('>=1 <2'), null);
});

test('an unreadable range warns and never blocks', async () => {
  const out = await install('>=1 nope');
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
  assert.match(out.systemMessage, /picked: this version range is not resolved, so no version was checked/);
});
