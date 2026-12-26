// Five upgrades of which two break the tests: the plan and try/try.sh together must still end green with
// one upgrade. Real npm resolves against a fake registry on 127.0.0.1; try.sh gets a fake `npm ci`.
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planFix, selectionFor } from '../src/fix/plan.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../try/try.sh', import.meta.url));
const names = ['a', 'b', 'c', 'd', 'e'];

test('two of five upgrades break the tests: one good upgrade still gets its PR', { timeout: 180_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'two-bad-'));
  const versions = ['1.0.0'];
  const server = createServer((req, res) => {
    const name = req.url.slice(1).split('?')[0];
    res.setHeader('content-type', 'application/json');
    if (!names.includes(name)) { res.statusCode = req.method === 'POST' ? 200 : 404; return res.end('{"results":[{},{},{},{},{}]}'); }
    res.end(JSON.stringify({
      name, 'dist-tags': { latest: versions.at(-1) },
      versions: Object.fromEntries(versions.map((v) => [v, { name, version: v, dist: { tarball: `${base}/${name}-${v}.tgz`, integrity: 'sha512-AAAA' } }])),
      time: Object.fromEntries(versions.map((v) => [v, '2026-01-01T00:00:00.000Z'])),
    }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const repo = join(tmp, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      name: 'app', version: '1.0.0', scripts: { test: 'set below' }, dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])),
    }));
    await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--audit=false', `--registry=${base}`, `--cache=${join(tmp, 'cache')}`], { cwd: repo });
    versions.push('1.0.1');

    const { plan, text, sha256, nothing } = await planFix({
      repo, registry: base, osv: base, cache: join(tmp, 'cache'), now: new Date('2026-06-01T00:00:00Z'),
      lookup: async () => names.map((n) => ({ id: `GHSA-${n}`, package: n, version: '1.0.0', severity: 'HIGH', fixed: '1.0.1', relation: 'direct', summary: '' })),
    });
    assert.deepEqual(plan?.upgrades.map((u) => u.name), names, nothing);

    // `a` and `b` break the tests, so the first good upgrade on its own is `c`.
    mkdirSync(join(tmp, 'bin'));
    writeFileSync(join(tmp, 'bin/npm'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(tmp, 'bin/npm'), 0o755);
    writeFileSync(join(tmp, 'plan.json'), text);
    writeFileSync(join(tmp, 'check.cjs'), `
      const { packages } = JSON.parse(require('fs').readFileSync('package-lock.json'));
      process.exit(['a', 'b'].some((n) => packages['node_modules/' + n].version === '1.0.1') ? 1 : 0);`);
    await run('bash', [script], { cwd: repo, timeout: 60_000, env: {
      PATH: `${join(tmp, 'bin')}:${process.env.PATH}`, HOME: tmp, RUNNER_TEMP: tmp, GITHUB_OUTPUT: join(tmp, 'output'),
      PLAN_FILE: join(tmp, 'plan.json'), PLAN_SHA256: sha256, TARGET_PATH: '.', TEST_COMMAND: `node ${join(tmp, 'check.cjs')}`,
    } });
    const output = readFileSync(join(tmp, 'output'), 'utf8');
    assert.match(output, /^result=green$/m, output);

    const { upgrades, listed } = selectionFor(plan, /^index=(\d+)$/m.exec(output)[1], /^no-install=(.*)$/m.exec(output)[1]);
    assert.deepEqual(upgrades.map((u) => u.name), ['c']);
    assert.deepEqual(listed.map((u) => u.name), ['a', 'b', 'd', 'e']);
    for (const u of listed) assert.equal(u.reason, 'left out: the tests failed with every larger set that was tried.');
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
