// The monthly report names what was installed, and a PR says "npm ci failed" only when that is what happened.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { run as monthly } from '../scripts/monthly-report.mjs';
import { prBody } from '../src/fix/body.mjs';
import { selectionFor } from '../src/fix/plan.mjs';
import { blocked } from '../src/fix/select.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'report-versions-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const lock = (n) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: `1.0.${n}` }, 'node_modules/b': { version: `1.0.${n}` } } });
const up = (name) => ({ name, from: ['1.0.0'], to: '1.0.1', severity: 'HIGH', verdict: 'unsure', why: 'w', before: ['1.0.0'],
  advisories: [{ id: 'GHSA-aaaa-bbbb-cccc', version: '1.0.0', severity: 'HIGH', fixed: '1.0.1', summary: 's', verdict: 'unsure', why: 'w', file: null, line: null, evidence: null }] });
const set = (n) => ({ 'package-lock.json': lock(n) });
const plan = {
  upgrades: [up('a'), up('b')], listed: [], warnings: [], group: set(5),
  leaveOneOut: [{ without: 'b', includes: ['a'], files: set(6) }, { includes: ['b'], files: set(7) }],
};

async function report(body) {
  const out = [], err = [];
  const pr = { number: 1, created_at: '2026-02-02T00:00:00Z', state: 'closed', merged_at: null, user: { login: 'github-actions[bot]', id: 41898282 }, body, title: 't', head: { ref: 'ringosec/fix', repo: { full_name: 'o/a' } } };
  const code = await monthly(['--repo', 'o/a', '--month', '2026-02'], {
    fetch: async () => new Response(JSON.stringify([pr])), now: new Date('2026-03-01T00:00:00Z'), env: {}, log: (l) => out.push(l), error: (l) => err.push(l),
  });
  assert.equal(code, 0, err.join('\n'));
  return out.join('\n');
}

test('the report names the installed versions, and the marker still holds the planned ones', async () => {
  const { body } = prBody(selectionFor(plan, 0));
  assert.deepEqual([...blocked([body])], ['a@1.0.1', 'b@1.0.1']);
  const out = await report(body);
  assert.match(out, /\| `a@1\.0\.5`, `b@1\.0\.5` \|$/m);
  assert.doesNotMatch(out, /lowest fixed/);
});

test('an older pull request has only planned versions, and the report says so', async () => {
  assert.match(await report('<!-- ringosec a@1.0.1 -->'), /\| `a@1\.0\.1` \(lowest fixed version\) \|$/m);
});

test('two majors of one package each keep their own installed version', async () => {
  const two = [{ ...up('a'), now: '1.0.9' }, { ...up('a'), from: ['2.0.0'], to: '2.0.1', now: '2.0.4' }];
  assert.match(await report(prBody({ upgrades: two, listed: [], warnings: [] }).body), /`a@1\.0\.9`, `a@2\.0\.4`/);
});

const reason = (index, noInstall) => selectionFor(plan, index, noInstall).listed[0].reason;
test('a left-out upgrade says whether npm ci or the tests failed, and does not guess', () => {
  assert.equal(reason(1, '0'), 'left out: npm ci failed with every upgrade together.');
  assert.equal(reason(1, 'none'), 'left out: the tests did not pass with every upgrade together.');
  assert.equal(reason(2, '0,1'), 'left out: npm ci failed with every larger set that was tried.');
  assert.equal(reason(2, 'none'), 'left out: the tests failed with every larger set that was tried.');
  assert.equal(reason(2, '1'), 'left out: npm ci or the tests failed with every larger set that was tried.');
  for (const odd of [undefined, '', 'x', '0\n1', '0,']) {
    assert.equal(reason(1, odd), 'left out: npm ci or the tests failed with every upgrade together.');
    assert.equal(reason(2, odd), 'left out: npm ci or the tests failed with every larger set that was tried.');
  }
});

// try.sh with a fake npm that cannot install the versions named in $bad.
function tried(name, bad, command) {
  const at = join(dir, name);
  mkdirSync(join(at, 'repo'), { recursive: true });
  mkdirSync(join(at, 'bin'));
  writeFileSync(join(at, 'repo/package.json'), '{"scripts":{"test":"set below"}}');
  writeFileSync(join(at, 'repo/package-lock.json'), lock(0));
  writeFileSync(join(at, 'bin/npm'), `#!/bin/sh\n! grep -qE '1\\.0\\.(${bad})"' package-lock.json\n`);
  chmodSync(join(at, 'bin/npm'), 0o755);
  const text = JSON.stringify(plan);
  writeFileSync(join(at, 'plan.json'), text);
  execFileSync('bash', [join(root, 'try/try.sh')], { cwd: join(at, 'repo'), timeout: 60_000, stdio: 'pipe', env: {
    PATH: `${join(at, 'bin')}:${process.env.PATH}`, HOME: at, RUNNER_TEMP: at, GITHUB_OUTPUT: join(at, 'output'),
    PLAN_FILE: join(at, 'plan.json'), PLAN_SHA256: createHash('sha256').update(text).digest('hex'), TARGET_PATH: '.', TEST_COMMAND: command,
  } });
  const output = readFileSync(join(at, 'output'), 'utf8');
  const get = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(output)?.[1];
  return { index: get('index'), noInstall: get('no-install') };
}

test('try.sh reports the sets that did not install', () => {
  assert.deepEqual(tried('install', '5', 'true'), { index: '1', noInstall: '0' });
  assert.deepEqual(tried('both', '5|6', 'true'), { index: '2', noInstall: '0,1' });
  assert.deepEqual(tried('tests', 'x', "! grep -q '1.0.5' package-lock.json"), { index: '1', noInstall: 'none' });
});

test('the value reaches the job that opens the pull request', () => {
  const read = (file) => readFileSync(join(root, file), 'utf8');
  assert.ok(read('try/action.yml').includes('no-install:') && read('try/action.yml').includes('${{ steps.try.outputs.no-install }}'));
  const yml = read('.github/workflows/fix.yml');
  assert.ok(yml.includes('no-install: ${{ steps.try.outputs.no-install }}'));
  assert.ok(yml.includes('RINGOSEC_NO_INSTALL: ${{ needs.try.outputs.no-install }}'));
  assert.ok(read('src/fix/action.mjs').includes('env.RINGOSEC_NO_INSTALL'));
  assert.ok(read('src/fix/gitlab.mjs').includes("tried['no-install']"));
});
