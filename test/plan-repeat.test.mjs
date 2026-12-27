// One plan asks npm each thing once: the same command on the same files is answered from memory.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix } from '../src/fix/plan.mjs';
import { resolveUpgrades } from '../src/fix/resolve.mjs';
import { startStub } from './stub.mjs';

const { PATH } = process.env;
const tmp = mkdtempSync(join(tmpdir(), 'plan-repeat-'));
const repo = join(tmp, 'app');
const log = join(tmp, 'log');
const fail = join(tmp, 'fail'); // when it exists, the next install fails once
const NAMES = ['a', 'b', 'c', 'd', 'e'];
let stub;
const version = (name, v, more) => ({ age: 60, name, version: v, ...more, dist: { tarball: `http://127.0.0.1/${name}-${v}.tgz`, integrity: 'sha512-AAAA' } });

before(async () => {
  // d@1.0.1 asks for an a that does not exist, so it is dropped and e takes its place in a second round.
  stub = await startStub({ packages: Object.fromEntries(NAMES.map((n) => [n, { versions: {
    '1.0.0': version(n, '1.0.0'), '1.0.1': version(n, '1.0.1', n === 'd' ? { peerDependencies: { a: '^2.0.0' } } : {}),
  } }])) });
  mkdirSync(repo);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: Object.fromEntries(NAMES.map((n) => [n, '1.0.0'])) }));
  // Not the sync one: the stub answers from this process.
  await promisify(execFile)('npm', ['install', '--package-lock-only', '--ignore-scripts', `--registry=${stub.url}`, `--cache=${tmp}/cache`], { cwd: repo });
  const real = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  // Each call that succeeds is logged as "<hash of the files it starts from> <arguments>".
  writeFileSync(join(tmp, 'npm'), `#!/bin/sh
case "$1" in install) [ -f '${fail}' ] && rm '${fail}' && echo 'npm error code ERESOLVE' >&2 && exit 1 ;; esac
h=$(cat package.json package-lock.json .npmrc 2>/dev/null | cksum | tr ' ' -)
line="$h $(echo "$*" | sed -e 's/ --git=[^ ]*//' -e 's/ --before=[^ ]*//')"
'${real}' "$@"
code=$?
[ $code = 0 ] && echo "$line" >> '${log}'
exit $code
`, { mode: 0o755 });
  process.env.PATH = `${tmp}${delimiter}${PATH}`;
});
after(async () => {
  process.env.PATH = PATH;
  await stub?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const calls = () => {
  const lines = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  rmSync(log, { force: true });
  return lines;
};
const repeated = (lines) => lines.filter((l, i) => lines.indexOf(l) !== i).map((l) => l.split(' ').slice(1, 3).join(' '));
const installs = (lines) => lines.filter((l) => l.split(' ')[1] === 'install');
const lookup = async (packages) => packages.filter((p) => p.version === '1.0.0')
  .map(({ name, version }) => ({ package: name, version, fixed: '1.0.1', id: `GHSA-${name}`, severity: 'HIGH', relation: 'direct', summary: 's' }));
const plan = (more) => planFix({ repo, lookup, cap: 4, registry: stub.url, osv: stub.url, cache: join(tmp, 'cache'), ...more });

test('a two-round plan asks each thing once, and its text is the same as without the cache', { timeout: 600_000 }, async () => {
  let rounds = 0;
  calls();
  const cached = await plan({ resolveSets: (input) => { rounds++; return resolveUpgrades(input); } });
  const lines = calls();
  assert.equal(rounds, 2);
  assert.deepEqual(cached.plan.upgrades.map((u) => u.name), ['a', 'b', 'c', 'e']);
  for (const name of NAMES) assert.equal(lines.filter((l) => l.includes(` view ${name} time `)).length, 1, `publish times of ${name}`);
  // --version is asked once a round; it costs no registry or tree work.
  assert.deepEqual(repeated(lines).filter((l) => /^(view|ls|install|update) /.test(l)), []);

  const plain = await plan({ resolveSets: ({ memo, ...input }) => resolveUpgrades(input) });
  assert.ok(calls().length > lines.length);
  assert.equal(cached.text, plain.text);
});

test('the same files run npm once, a changed lockfile runs it again, and a failure is tried again', { timeout: 600_000 }, async () => {
  const memo = new Map();
  const now = new Date();
  const ask = () => resolveUpgrades({ repo, registry: stub.url, osv: stub.url, cache: join(tmp, 'cache'), now, memo, upgrades: [{ name: 'a', target: '1.0.1', direct: true }] });
  calls();

  writeFileSync(fail, '');
  assert.deepEqual((await ask()).upgraded, []);
  assert.equal(installs(calls()).length, 0);
  const first = await ask();
  assert.deepEqual(first.upgraded.map((u) => u.name), ['a']);
  assert.equal(installs(calls()).length, 1);

  assert.deepEqual(await ask(), first);
  assert.equal(installs(calls()).length, 0);

  const lock = join(repo, 'package-lock.json');
  const text = readFileSync(lock, 'utf8');
  writeFileSync(lock, `${text}\n`);
  try {
    assert.deepEqual((await ask()).upgraded.map((u) => u.name), ['a']);
    assert.equal(installs(calls()).length, 1);
  } finally {
    writeFileSync(lock, text);
  }
});
