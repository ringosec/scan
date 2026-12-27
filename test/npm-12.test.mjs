// npm 12 prints `npm view <name> time` and `peerDependencies` as a list of one object; npm 11 prints the object itself.
// The real npm CLI behind a stand-in that prints the npm 12 form, against a fake registry and OSV on 127.0.0.1.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';
import { startStub } from './stub.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'npm-12-test-'));
const other = join(tmp, 'other-answer'); // when it exists, its text is the answer for `time`
const PATH = process.env.PATH;
let stub;

before(async () => {
  const pkg = (name, versions) => ({ versions: Object.fromEntries(Object.entries(versions).map(([v, extra]) => [v, {
    age: 100, name, version: v, ...extra, dist: { tarball: `http://127.0.0.1/${name}-${v}.tgz`, integrity: 'sha512-AAAA' } }])) });
  stub = await startStub({ packages: {
    dep: pkg('dep', { '1.0.0': {}, '1.0.1': {} }),
    pinned: pkg('pinned', { '1.0.0': { dependencies: { dep: '1.0.0' } } }),
    plugin: pkg('plugin', { '1.0.0': { peerDependencies: { dep: '<1.0.1' } } }),
    picky: pkg('picky', { '1.0.0': {}, '1.0.1': { peerDependencies: { dep: '>=1.0.1' } } }),
  } });
  const real = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  writeFileSync(join(tmp, 'npm'), `#!/bin/sh
[ "$1" = --version ] && { echo 12.2.3; exit 0; }
if [ "$1" = view ] && { [ "$3" = time ] || [ "$3" = peerDependencies ]; }; then
  [ "$3" = time ] && [ -f '${other}' ] && exec cat '${other}'
  out=$('${real}' "$@") || exit $?
  case "$out" in '{'*) printf '[%s]' "$out" ;; *) printf '%s' "$out" ;; esac
  exit 0
fi
exec '${real}' "$@"
`, { mode: 0o755 });
  process.env.PATH = `${tmp}${delimiter}${PATH}`;
});

after(() => {
  process.env.PATH = PATH;
  stub?.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function plan(name, dependencies) {
  const repo = mkdtempSync(join(tmp, 'repo-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies }));
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${stub.url}`, `--cache=${join(tmp, 'cache')}`], { cwd: repo });
  const lookup = async () => [{ package: name, version: '1.0.0', id: 'GHSA-aaaa-bbbb-cccc', severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 'bad' }];
  return planFix({ repo, lookup, registry: stub.url, osv: stub.url, cache: join(tmp, 'cache') });
}
const slow = { timeout: 180_000 };

test('npm 12: a published upgrade is planned', slow, async () => {
  const out = await plan('dep', { dep: '1.0.0' });
  assert.deepEqual(out.plan?.upgrades.map((u) => `${u.name} ${u.to}`), ['dep 1.0.1'], JSON.stringify(out.listed));
});

test('npm 12: a peer conflict still names the package', slow, async () => {
  const out = await plan('picky', { picky: '1.0.0', dep: '1.0.0', pinned: '1.0.0', plugin: '1.0.0' });
  assert.deepEqual((out.plan ?? out).listed.map((l) => l.reason),
    ['peer dependency conflict (ERESOLVE): picky 1.0.1 asks for dep >=1.0.1, and 1.0.0 is installed']);
});

test('an answer without dates stops the plan and names the npm version, never "not published"', slow, async (t) => {
  t.after(() => rmSync(other, { force: true }));
  for (const answer of ['[]', '[{}, {}]', '{"dep":{"1.0.1":"2026-01-01T00:00:00.000Z"}}', '"1.0.1"', 'null']) {
    writeFileSync(other, answer);
    await assert.rejects(plan('dep', { dep: '1.0.0' }), /npm 12\.2\.3.*publish dates of dep/, answer);
  }
});
