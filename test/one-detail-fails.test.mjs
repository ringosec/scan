// One advisory whose details cannot be read must not hide the others, in `ringosec scan` and `ringosec new`.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { planFix } from '../src/fix/plan.mjs';
import { startStub } from './stub.mjs';

const CLI = process.env.RINGOSEC_TEST_CLI ?? resolve('src/cli.mjs');
const names = ['bad-pkg', 'other-pkg', ...Array.from({ length: 20 }, (_, i) => `many-${i}`)];
const packages = Object.fromEntries(names.map((n) => [n, { versions: { '1.0.0': {} } }]));
const malware = { id: 'MAL-1', name: 'bad-pkg', versions: 'all', summary: 'steals tokens' };
const other = { id: 'GHSA-other', name: 'other-pkg', versions: 'all', summary: 'a slow regex', database_specific: { severity: 'HIGH' } };
let dir;

const write = (deps) => {
  const dependencies = Object.fromEntries(deps.map((n) => [n, '1.0.0']));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    name: 'app', version: '1.0.0', lockfileVersion: 3,
    packages: { '': { name: 'app', version: '1.0.0', dependencies }, ...Object.fromEntries(deps.map((n) => [`node_modules/${n}`, { version: '1.0.0' }])) },
  }));
};

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ringosec-detail-'));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  write([]);
  git('add', '.'); git('commit', '-qm', 'base');
  write(names.slice(0, 2));
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function run(vulns, args, fail) {
  const stub = await startStub({ packages, vulns, fail });
  try {
    const result = await new Promise((done) => execFile('node', [CLI, ...args], { env: { ...process.env, RINGOSEC_OSV_URL: stub.url, RINGOSEC_NPM_URL: stub.url }, timeout: 60_000 },
      (e, stdout, stderr) => done({ status: e?.code ?? 0, stdout, stderr })));
    return { ...result, details: stub.asked.filter((a) => a.url.startsWith('/v1/vulns/')).length };
  } finally { await stub.close(); }
}
const scan = (vulns, fail) => run(vulns, ['scan', dir], fail);
const json = async (vulns, fail) => {
  const { status, stdout } = await run(vulns, ['scan', dir, '--json'], fail);
  const out = JSON.parse(stdout);
  const valid = new Ajv().compile(JSON.parse(readFileSync('schema/scan-v1.json', 'utf8')));
  assert.ok(valid(out), JSON.stringify(valid.errors));
  return { status, d: out.dependencies };
};
const fresh = (vulns, fail) => run(vulns, ['new', dir, '--base', 'main'], fail);

test('malware that was read is named when another detail fails', async () => {
  const vulns = [malware, { ...other, fail: 404 }];
  const text = await scan(vulns);
  assert.equal(text.status, 2);
  assert.match(text.stdout, /MALWARE {3}bad-pkg@1\.0\.0 {2}MAL-1 {2}no fixed version {2}direct {2}steals tokens/);
  assert.match(text.stdout, /did not finish: .*HTTP 404/);
  assert.match(text.stdout, /details not read {2}other-pkg@1\.0\.0 {2}GHSA-other/);
  assert.match(text.stdout, /Next: .*run `ringosec scan` again/);
  assert.doesNotMatch(text.stdout, /can reach|clean:/);
  const { status, d } = await json(vulns);
  assert.equal(status, 2);
  assert.equal(d.ran, true);
  assert.deepEqual(d.advisories.map((a) => a.id), ['MAL-1']);
  assert.deepEqual(d.unread, [{ package: 'other-pkg', version: '1.0.0', id: 'GHSA-other', error: 'OSV answered HTTP 404' }]);
});

test("malware counts when its own detail fails", async () => {
  const vulns = [{ ...malware, fail: 404 }, other];
  const text = await scan(vulns);
  assert.equal(text.status, 2);
  assert.match(text.stdout, /MALWARE {3}bad-pkg@1\.0\.0 {2}MAL-1 {2}details not read {2}direct/);
  assert.match(text.stdout, /HIGH {6}other-pkg@1\.0\.0/);
  const { d } = await json(vulns);
  assert.deepEqual(d.advisories.map((a) => [a.id, a.severity, a.fixed]), [['MAL-1', 'MALWARE', null], ['GHSA-other', 'HIGH', null]]);
  assert.deepEqual(Object.keys(d.advisories[0]), Object.keys(d.advisories[1]));
  assert.deepEqual(d.unread.map((u) => u.id), ['MAL-1']);
});

test('no SARIF file is written from an incomplete check', async () => {
  const file = join(dir, 'out.sarif');
  const { status, stderr } = await run([malware, { ...other, fail: 404 }], ['scan', dir, '--sarif', file]);
  assert.equal(status, 2);
  assert.match(stderr, /was not written/);
  assert.equal(existsSync(file), false);
});

test('new: what was read is listed, and what was not is named', async () => {
  const { status, stdout, stderr } = await fresh([malware, { ...other, fail: 404 }]);
  assert.equal(status, 2);
  assert.match(stdout, /bad-pkg@1\.0\.0 .*\n {4}MALWARE {2}MAL-1 {2}no fixed version {2}steals tokens/);
  assert.match(stdout, /other-pkg@1\.0\.0 .*\n {4}details not read {2}GHSA-other/);
  assert.match(stderr, /Details not read for 1 advisory: OSV answered HTTP 404/);
  const own = await fresh([{ ...malware, fail: 404 }]);
  assert.equal(own.status, 2);
  assert.match(own.stdout, /MALWARE {2}MAL-1 {2}details not read/);
});

test('a dead service is not asked for every advisory', async () => {
  write(names);
  try {
    const all = names.slice(2).map((name) => ({ id: `GHSA-${name}`, name, versions: 'all', fail: 404 }));
    const { status, stdout, details } = await scan(all);
    assert.equal(status, 2);
    assert.equal(details, 8);
    assert.match(stdout, /details not read for 20 advisories/);
  } finally { write(names.slice(0, 2)); }
});

test('when the id list itself fails, the check did not run', async () => {
  const text = await scan([malware], { osv: 400 });
  assert.equal(text.status, 2);
  assert.match(text.stdout, /the advisory check did not run: OSV answered HTTP 400/);
  const { d } = await json([malware], { osv: 400 });
  assert.deepEqual(d, { ran: false, error: 'OSV answered HTTP 400' });
});

test('nothing changes when every detail is read', async () => {
  const text = await scan([malware, other]);
  assert.equal(text.status, 1);
  assert.doesNotMatch(text.stdout, /not read|did not finish/);
  const { status, d } = await json([malware, other]);
  assert.equal(status, 1);
  assert.deepEqual(Object.keys(d), ['ran', 'checked', 'skipped', 'advisories']);
  const added = await fresh([malware, other]);
  assert.equal(added.status, 1);
  assert.equal(added.stderr, '');
});

test('the weekly fix still refuses to plan from incomplete advisories', async () => {
  const stub = await startStub({ packages, vulns: [malware, { ...other, fail: 404 }] });
  const cache = mkdtempSync(join(tmpdir(), 'ringosec-detail-cache-'));
  try {
    await assert.rejects(planFix({ repo: dir, osv: stub.url, registry: stub.url, cache, now: new Date() }), /OSV answered HTTP 404/);
  } finally { await stub.close(); rmSync(cache, { recursive: true, force: true }); }
});
