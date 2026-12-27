// A dry run of the built Action puts the PR it would open in the job summary.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const action = fileURLToPath(new URL('../dist/index.mjs', import.meta.url));

test('dry run: title and body are in the job summary, the log stays fenced, the token is masked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-dry-run-'));
  try {
    const upgrade = { name: 'alpha', from: ['1.0.0'], to: '1.0.1', verdict: 'unsure', why: 'no reachability verdict', remaining: [],
      advisories: [{ id: 'GHSA-alpha', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 'bad <img src=x>' }] };
    const text = JSON.stringify({ upgrades: [upgrade], listed: [], warnings: [], group: {}, leaveOneOut: [] });
    const plan = join(dir, 'plan.json'), summary = join(dir, 'summary');
    writeFileSync(plan, text);
    writeFileSync(summary, '');
    const r = spawnSync(process.execPath, [action], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        RINGOSEC_MODE: 'open',
        RINGOSEC_DRY_RUN: 'true',
        RINGOSEC_PLAN_FILE: plan,
        RINGOSEC_PLAN_SHA256: createHash('sha256').update(text).digest('hex'),
        RINGOSEC_INDEX: '0',
        RINGOSEC_LOG: '```\n<img src=y> sekret-token',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: 'b'.repeat(40),
        GITHUB_TOKEN: 'sekret-token',
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const written = readFileSync(summary, 'utf8');
    assert.match(written, /fix\(deps\): upgrade 1 package with known advisories/);
    assert.match(written, /^## Upgrades$/m);
    assert.match(written, /`bad <img src=x>`/);
    assert.match(written, /^````\n```\n<img src=y> \*\*\*\n````$/m);
    assert.doesNotMatch(written, /sekret-token/);
    // How to get the real PR: both steps, between the dry-run line and the PR.
    const head = written.slice(0, written.indexOf('## Upgrades'));
    assert.match(head, /dry run, nothing is opened\n\n.*`dry-run: false` in the workflow file/);
    assert.match(head, /Turn on "Allow GitHub Actions to create and approve pull requests"/);
    assert.doesNotMatch(head, /Re-run failed jobs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The next step after a dry run depends on where the dry run was asked for: the event's own input, or the file.
const head = (event) => {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-dry-next-'));
  try {
    const text = JSON.stringify({ upgrades: [], listed: [], warnings: [], group: { 'package.json': '{}\n' }, leaveOneOut: [] });
    const plan = join(dir, 'plan.json'), summary = join(dir, 'summary'), eventFile = join(dir, 'event.json');
    writeFileSync(plan, text);
    writeFileSync(summary, '');
    writeFileSync(eventFile, JSON.stringify(event));
    const r = spawnSync(process.execPath, [action], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        RINGOSEC_MODE: 'open',
        RINGOSEC_DRY_RUN: 'true',
        RINGOSEC_PLAN_FILE: plan,
        RINGOSEC_PLAN_SHA256: createHash('sha256').update(text).digest('hex'),
        RINGOSEC_INDEX: '0',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: 'b'.repeat(40),
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_EVENT_PATH: eventFile,
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return readFileSync(summary, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('a dry run from the checkbox says to run it again without the box, not to edit the file', () => {
  for (const ticked of ['true', true]) {
    const written = head({ inputs: { 'dry-run': ticked } });
    assert.match(written, /dry run, nothing is opened\n\nRun it again without the dry-run box\.\n/);
    assert.doesNotMatch(written, /dry-run: false/);
  }
});

test('a dry run from the workflow file says to change the file', () => {
  for (const event of [{}, { inputs: null }, { inputs: { 'dry-run': 'false' } }, { schedule: '17 6 * * 1' }]) {
    assert.match(head(event), /dry run, nothing is opened\n\nSet `dry-run: false` in the workflow file that calls the weekly fix\.\n/);
  }
});

// GitHub, stubbed inside the Action process: no open PR, no branch yet, every write succeeds.
const stub = `globalThis.fetch = async (url) => {
  if (url.includes('/git/ref/')) return new Response('{}', { status: 404 });
  if (url.includes('/pulls?')) return new Response('[]');
  const oid = 'c'.repeat(40);
  return new Response(JSON.stringify({ node_id: 'R', number: 1, html_url: 'u', data: { createCommitOnBranch: { commit: { oid } } } }));
};`;

test('real run: the job summary names neither step', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-real-run-'));
  try {
    const text = JSON.stringify({ upgrades: [], listed: [], warnings: [], group: { 'package.json': '{}\n' }, leaveOneOut: [] });
    const plan = join(dir, 'plan.json'), summary = join(dir, 'summary');
    writeFileSync(plan, text);
    writeFileSync(summary, '');
    const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(stub)}`, action], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        RINGOSEC_MODE: 'open',
        RINGOSEC_DRY_RUN: 'false',
        RINGOSEC_PLAN_FILE: plan,
        RINGOSEC_PLAN_SHA256: createHash('sha256').update(text).digest('hex'),
        RINGOSEC_INDEX: '0',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: 'b'.repeat(40),
        GITHUB_REF_NAME: 'main',
        GITHUB_TOKEN: 'sekret-token',
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const written = readFileSync(summary, 'utf8');
    assert.match(written, /^ringosec: opened: /);
    assert.doesNotMatch(written, /dry-run: false|Allow GitHub Actions/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
