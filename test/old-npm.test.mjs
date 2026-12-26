// npm 6 cannot work with lockfile version 2 or 3: the plan stops with a reason, before any upgrade is tried.
// The real npm CLI behind a stand-in that answers `--version`, against a fake registry and OSV on 127.0.0.1.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';
import { startStub } from './stub.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'old-npm-test-'));
const log = join(tmp, 'npm.log');
const answer = join(tmp, 'version');
const PATH = process.env.PATH;
let stub, repo;

before(async () => {
  const version = (v) => ({ age: 100, name: 'other', version: v, dist: { tarball: `http://127.0.0.1/other-${v}.tgz`, integrity: 'sha512-AAAA' } });
  stub = await startStub({ packages: { other: { versions: { '1.0.0': version('1.0.0'), '1.0.1': version('1.0.1') } } } });
  repo = mkdtempSync(join(tmp, 'repo-'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { other: '1.0.0' } }));
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false',
    `--registry=${stub.url}`, `--cache=${join(tmp, 'cache')}`], { cwd: repo });
  const real = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  const bin = mkdtempSync(join(tmp, 'bin-'));
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$1" >> '${log}'\n[ "$1" = --version ] && exec cat '${answer}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${PATH}`;
});

after(() => {
  process.env.PATH = PATH;
  stub?.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function plan(npmVersion) {
  writeFileSync(answer, `${npmVersion}\n`);
  writeFileSync(log, '');
  const lookup = async () => [{ package: 'other', version: '1.0.0', id: 'GHSA-other', severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: 'bad' }];
  return planFix({ repo, lookup, registry: stub.url, osv: stub.url, cache: join(tmp, 'cache') });
}
const slow = { timeout: 180_000 };

test('npm 6: one reason with its version and the way out, and nothing else is run', slow, async () => {
  const out = await plan('6.14.18');
  assert.match(out.nothing ?? '', /npm 6\.14\.18.*\.nvmrc/);
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.listed, []);
  assert.deepEqual([...new Set(readFileSync(log, 'utf8').trim().split('\n'))], ['--version']);
});

test('npm 7 and 10 plan as before', slow, async () => {
  for (const v of ['7.0.0', '10.9.2']) assert.deepEqual((await plan(v)).plan?.upgrades.map((u) => u.name), ['other'], v);
});
