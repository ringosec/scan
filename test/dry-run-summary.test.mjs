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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
