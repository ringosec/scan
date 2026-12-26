// .github/ringosec-not-now.json: a package waits until a date, with a reason, and never silently.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { prBody } from '../src/fix/body.mjs';
import { planFix } from '../src/fix/plan.mjs';

const NOW = new Date('2026-12-24T05:43:00Z');
const top = mkdtempSync(join(tmpdir(), 'ringosec-not-now-'));
after(() => rmSync(top, { recursive: true, force: true }));
const dir = join(top, 'repo'), FILE = join(dir, '.github', 'ringosec-not-now.json');
mkdirSync(join(dir, '.github'), { recursive: true });
writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' } } }));

const advisory = (name, severity = 'HIGH', id = `GHSA-${name}`) => ({ package: name, version: '1.0.0', id, severity, fixed: '1.0.1', relation: 'direct', summary: name });
const resolveSets = async ({ upgrades }) => ({
  upgraded: upgrades.map((u) => ({ ...u, remaining: [] })), group: { 'package-lock.json': 'x' }, leaveOneOut: [], dropped: [],
});
const plan = (file, advisories = [advisory('a'), advisory('b')], over = {}) => {
  rmSync(FILE, { force: true });
  if (file !== undefined) writeFileSync(FILE, typeof file === 'string' ? file : JSON.stringify(file));
  return planFix({ repo: dir, now: NOW, lookup: async () => structuredClone(advisories), resolveSets, ...over });
};
const names = (out) => out.plan.upgrades.map((u) => u.name);
const entry = (over) => ({ package: 'a', reason: 'we move off it', until: '2027-01-10', ...over });

test('an active entry is listed with its reason and date, and frees its place', async () => {
  assert.deepEqual(names(await plan(undefined, undefined, { cap: 1 })), ['a']);
  const out = await plan([entry()], undefined, { cap: 1 });
  assert.deepEqual(names(out), ['b']);
  assert.match(prBody(out.plan).body, /- `a` `1\.0\.0` → `1\.0\.1`, HIGH: not now, until `2027-01-10`: `we move off it`/);
});

test('from its date on, the package is proposed again', async () => {
  for (const until of ['2026-12-24', '2025-01-01']) assert.deepEqual(names(await plan([entry({ until })])), ['a', 'b']);
  assert.deepEqual(names(await plan([entry({ until: '2026-12-25' })])), ['b']);
});

test('malware is never skipped', async () => {
  assert.deepEqual(names(await plan([entry()], [advisory('a', 'UNKNOWN', 'MAL-2026-1')])), ['a']);
});

test('an urgent run waits for a critical one too, but keeps what the open PR has', async () => {
  const list = [advisory('a', 'CRITICAL'), advisory('b', 'CRITICAL')];
  assert.deepEqual(names(await plan([entry()], list, { urgent: true })), ['b']);
  assert.deepEqual(names(await plan([entry()], list, { urgent: true, openBody: '<!-- ringosec a@1.0.1 -->' })), ['a', 'b']);
});

test('a skipped package is shown even when many others are listed', async () => {
  const many = Array.from({ length: 60 }, (_, i) => advisory(`p${i}`, 'CRITICAL'));
  assert.match(prBody((await plan([entry()], [...many, advisory('a', 'LOW')])).plan).body, /- `a`.*we move off it/);
});

test('the reason cannot write markdown, HTML or a marker into the PR', async () => {
  const reason = '`</code> @team [x](http://y) <!-- ringosec b@9.9.9 -->\n# hi';
  const { body } = prBody((await plan([entry({ reason })])).plan);
  assert.equal(body.match(/<!-- ringosec/g).length, 1);
  assert.doesNotMatch(body, /^# hi/m);
  assert.match(body, /`` `<\/code> @team/);
});

test('a bad file stops the run and names the line, even with no advisory', async () => {
  const good = JSON.stringify(entry({ reason: 'a, "b" ] }' }));
  const bad = (over) => `[\n  ${good},\n\n  ${JSON.stringify(entry({ package: 'b', ...over }))}\n]`;
  for (const [file, message] of [
    [bad({ reason: undefined }), /ringosec-not-now\.json line 4: .*reason/],
    [bad({ reason: '  ' }), /line 4: .*reason/],
    [bad({ package: 5 }), /line 4: .*package/],
    [bad({ package: 'a' }), /line 4: .*twice/],
    [bad({ until: undefined }), /line 4: .*until/],
    [bad({ until: '2027-02-30' }), /line 4: .*until/],
    [bad({ until: '1 May 2027' }), /line 4: .*until/],
    [bad({ until: '2027-06-23' }), /line 4: .*180 days/],
    [`[\n  ${good},\n  null\n]`, /line 3: /],
    ['[\n  {\n  oops\n]', /line 3: .*JSON/],
    [`[\n  ${good},\n]`, /line 3: .*JSON/],
    [`[\n  ${good},\n  {"package": x}\n]`, /line 3: .*JSON/],
    ['[\n  {', /JSON/],
    ['{}', /line 1: .*list/],
  ]) await assert.rejects(plan(file, []), message, file);
  await plan(bad({ until: '2027-06-22' }));
  await plan('\uFEFF[]');
});

test('a file that is a link out of the repo is refused', async () => {
  writeFileSync(join(top, 'outside.json'), '[]');
  rmSync(FILE, { force: true });
  symlinkSync(join(top, 'outside.json'), FILE);
  await assert.rejects(planFix({ repo: dir, now: NOW, lookup: async () => [], resolveSets }), /outside the repo/);
});
