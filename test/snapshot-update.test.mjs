// A test script that rewrites its snapshots, or runs only tests marked `only`: the PR still opens, but we say what it proves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prBody } from '../src/fix/body.mjs';

const REWRITES = [
  'vitest run -u', 'vitest run --update', 'npx vitest run src -u', 'CI=true vitest --run -u', 'vitest -u', 'vitest run -u --coverage', 'vitest run --update=all',
  'vitest run --update=false', 'vitest run --update false', 'vitest run -u false', // Vitest 4 rewrites them too: measured
  'eslint . && vitest run -u', 'vitest run -u && node check.js', 'node --test --test-update-snapshots', 'node --test-update-snapshots --test test/a.test.js',
];
const REAL = [
  'vitest run', 'node --test', 'vitest run --update=none', 'vitest run --update=new', 'vitest run -u none', 'vitest run --ui', 'vitest run --updated',
  'vitest run && node build.js -u', 'node build.js --test-update-snapshots', 'node --test-update-snapshots build.js', 'node --test a.js --test-update-snapshots',
  'npm run vitest -- -u', 'my-vitest run -u', 'echo "a && vitest run -u" && node --test', 'vitest run # -u', 'vitest run -t "a -u"',
];

function init(scripts) {
  const repo = mkdtempSync(join(tmpdir(), 'ringosec-snapshot-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 60_000 });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'], { cwd: repo, timeout: 60_000 });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts }));
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{}}}');
    const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix', repo], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  } finally { rmSync(repo, { recursive: true, force: true }); }
}
const SAYS = /The test script rewrites its snapshots, so a changed snapshot does not fail\./g;
const ONLY = /The test script only runs tests marked `only`, so the others cannot fail\./g;
const count = (text, says) => (text.match(says) ?? []).length;

test('only a runner started directly with the flag on is recognized; in doubt it is a normal script', async () => {
  const { rewritesSnapshots } = await import('../src/fix/test-script.mjs');
  for (const s of REWRITES) assert.equal(rewritesSnapshots({ test: s }), true, s);
  for (const s of REAL) assert.equal(rewritesSnapshots({ test: s }), false, s);
  for (const s of [undefined, null, {}, { test: null }, { test: 1 }, { test: ['vitest run -u'] }]) assert.equal(rewritesSnapshots(s), false);
  assert.equal(rewritesSnapshots({ test: 'vitest run -u || true' }), false, 'one that always passes has its own reason');
});

test('init says once that snapshots are rewritten, with the test-command hint, and never prints the script', () => {
  const plain = init({ test: 'vitest run -u secretdir' });
  assert.equal(count(plain, SAYS), 1);
  assert.match(plain, /Set test-command under `with:`/);
  assert.doesNotMatch(plain, /secretdir/);
  assert.match(init({ test: 'node --test --test-update-snapshots', 'test:unit': 'vitest run -u', 'test:ci': 'vitest run' }), /^ {2}test-command: npm run test:ci$/m);
});

test('init says once that only marked tests run', () => {
  assert.equal(count(init({ test: 'node --test --test-only' }), ONLY), 1);
});

test('init says nothing new about a normal test script', () => {
  for (const s of ['vitest run', 'node --test']) {
    const out = init({ test: s });
    assert.equal(count(out, SAYS) + count(out, ONLY), 0, s);
  }
});

const selection = { upgrades: [{ name: 'a', from: ['1.0.0'], to: '1.0.1', advisories: [{ id: 'GHSA-aaaa-bbbb-cccc', severity: 'high' }], severity: 'high', why: 'x', verdict: 'fixed', before: [], remaining: [], open: [], along: [] }], listed: [], warnings: [] };
test('the PR says it in its test run, and only then', () => {
  assert.equal(count(prBody(selection, { snapshots: true }).body, SAYS), 1);
  assert.equal(count(prBody(selection, {}).body, SAYS), 0);
});

test('the answer travels from the test job to the PR', () => {
  const read = (file) => readFileSync(file, 'utf8');
  assert.match(read('try/action.yml'), /snapshots:\n(?: {4}.*\n)*? {4}value: \$\{\{ steps\.try\.outputs\.snapshots \}\}/);
  const flow = read('.github/workflows/fix.yml');
  assert.match(flow, /^ {6}snapshots: \$\{\{ steps\.try\.outputs\.snapshots \}\}$/m);
  assert.match(flow, /^ {10}RINGOSEC_SNAPSHOTS: \$\{\{ needs\.try\.outputs\.snapshots \}\}$/m);
  assert.match(read('src/fix/action.mjs'), /snapshots: env\.RINGOSEC_SNAPSHOTS === 'true'/);
  assert.match(read('src/fix/gitlab.mjs'), /snapshots: tried\.snapshots === 'true'/);
});
