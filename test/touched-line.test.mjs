// The weekly PR says which upgraded packages the tests loaded. That comes from one more run of the tests, so it can never cost the PR.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prBody } from '../src/fix/body.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const { NODE_TEST_CONTEXT, NODE_V8_COVERAGE, ...clean } = process.env;

// A project whose tests load `used` and never load `idle`. The fake npm installs both.
function tryRun({ command = 'node --test', script: npmTest = 'node --test', testFile = "require('node:test')('x', () => { require('used'); });", limit = 100 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-touched-line-'));
  try {
    const repo = join(dir, 'repo'), bin = join(dir, 'bin');
    for (const d of [repo, bin]) mkdirSync(d);
    writeFileSync(join(dir, 'npm.cjs'), `
      const fs = require('fs');
      if (process.argv[2] === 'ci') {
        fs.appendFileSync(${JSON.stringify(join(dir, 'installs'))}, 'x');
        for (const n of ['used', 'idle']) { fs.mkdirSync('node_modules/' + n, { recursive: true }); fs.writeFileSync('node_modules/' + n + '/index.js', 'exports.a = 1;'); }
      } else {
        const run = require('child_process').spawnSync(JSON.parse(fs.readFileSync('package.json')).scripts.test, { shell: true, stdio: 'inherit' });
        process.exit(run.status);
      }`);
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nexec node '${join(dir, 'npm.cjs')}' "$@"\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    const pkg = JSON.stringify({ scripts: { test: npmTest } });
    writeFileSync(join(repo, 'package.json'), pkg);
    writeFileSync(join(repo, 'a.test.js'), testFile);
    const plan = JSON.stringify({
      upgrades: ['used', 'idle'].map((name) => ({ name, from: '1.0.0', to: '1.0.1' })),
      group: { 'package.json': `${pkg}\n` }, leaveOneOut: [],
    });
    writeFileSync(join(dir, 'plan.json'), plan);
    const done = spawnSync('bash', [script], {
      cwd: repo, encoding: 'utf8', timeout: 200_000, killSignal: 'SIGKILL',
      env: {
        ...clean, PATH: `${bin}:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir,
        GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        PLAN_FILE: join(dir, 'plan.json'), PLAN_SHA256: sha(plan), TARGET_PATH: '.', TEST_COMMAND: command, RINGOSEC_TRY_SECONDS: String(limit),
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    const output = readFileSync(join(dir, 'output'), 'utf8');
    const get = (key) => output.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1];
    return { result: get('result'), touched: get('touched'), codes: get('exit-codes'), flaky: get('flaky'), installs: readFileSync(join(dir, 'installs'), 'utf8').length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('one package the tests load and one they do not', () => {
  assert.deepEqual(tryRun(), { result: 'green', touched: 'rn', codes: '{"base":0,"0":0}', flaky: 'none', installs: 3 });
  assert.equal(tryRun({ command: 'npm test' }).touched, 'rn');
});

test('other test runners get no extra run', () => {
  const seen = tryRun({ command: 'npm test', script: 'node a.test.js', testFile: "require('used');" });
  assert.deepEqual([seen.result, seen.touched, seen.installs], ['green', 'none', 2]);
});

test('tests that fail while files are recorded cost neither the PR nor its verdict', () => {
  const testFile = "require('node:test')('x', () => { if (process.env.NODE_V8_COVERAGE) throw new Error('x'); require('used'); });";
  assert.deepEqual(tryRun({ testFile }), { result: 'green', touched: 'none', codes: '{"base":0,"0":0}', flaky: 'none', installs: 3 });
});

const upgrade = (name) => ({
  name, from: ['1.0.0'], to: '1.0.1', verdict: 'unsure', why: 'x', severity: 'HIGH', before: [], remaining: [], open: [], along: [],
  advisories: [{ id: 'GHSA-aaaa-bbbb-cccc', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'unsure', why: 'x' }],
});
const selection = (...names) => ({ upgrades: names.map(upgrade), listed: [], warnings: [], added: [], removed: 0 });
const bodyWith = (touched) => prBody(selection('used', 'idle', 'odd'), { baseExit: 0, exit: 0, touched }).body;

test('the PR says it in one line, and says loaded, not that the fixed code ran', () => {
  assert.match(bodyWith({ used: 'ran', idle: 'not seen', odd: 'unknown' }),
    /^Your tests loaded `used`\. They did not load `idle`, so they say little about it\. Not known for `odd`\.$/m);
  assert.match(bodyWith({ used: 'ran', idle: 'ran', odd: 'ran' }), /^Your tests loaded every upgraded package\.$/m);
});

test('with no answer the PR text is as before', () => {
  const before = bodyWith(undefined);
  assert.equal(bodyWith({}), before);
  assert.equal(bodyWith({ used: 'unknown', idle: 'unknown', odd: 'unknown' }), before);
  assert.doesNotMatch(before, /Your tests loaded|did not load/);
});

function open(touched) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-touched-line-'));
  try {
    const plan = JSON.stringify({ ...selection('used', 'idle'), leaveOneOut: [], group: { 'package.json': '{}\n' }, had: {}, covered: [] });
    writeFileSync(join(dir, 'plan.json'), plan);
    const done = spawnSync(process.execPath, [fileURLToPath(new URL('../dist/index.mjs', import.meta.url))], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, RINGOSEC_MODE: 'open', RINGOSEC_PLAN_FILE: join(dir, 'plan.json'), RINGOSEC_PLAN_SHA256: sha(plan), RINGOSEC_INDEX: '0',
        RINGOSEC_DRY_RUN: 'true', RINGOSEC_BASE_EXIT: '0', RINGOSEC_EXIT: '0', GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'abcdef1234',
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '1', ...(touched !== undefined && { RINGOSEC_TOUCHED: touched }),
      },
    });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    return done.stdout.match(/^.*(?:Your tests loaded|did not load).*$/m)?.[0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the built action reads the result, and ignores one it does not know', () => {
  assert.equal(open('rn'), 'Your tests loaded `used`. They did not load `idle`, so they say little about it.');
  for (const odd of [undefined, '', 'none', 'r', 'rnr', 'rx', 'rn\n@everyone']) assert.equal(open(odd), undefined, String(odd));
});

test('the workflow passes it from the try job to the PR job', () => {
  assert.match(read('try/action.yml'), /touched:\n(?: {4}.*\n)*? {4}value: \$\{\{ steps\.try\.outputs\.touched \}\}/);
  const flow = read('.github/workflows/fix.yml');
  assert.match(flow, /^ {6}touched: \$\{\{ steps\.try\.outputs\.touched \}\}$/m);
  assert.match(flow, /^ {10}RINGOSEC_TOUCHED: \$\{\{ needs\.try\.outputs\.touched \}\}$/m);
});
