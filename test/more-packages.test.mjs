// More than five upgrades: all are planned, and a failing set is split in halves to find the bad one.
// Real npm resolves against a fake registry on 127.0.0.1; try.sh gets a fake `npm ci`.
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
const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

test('every safe upgrade is planned, and the most that pass get their PR', { timeout: 280_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'more-packages-'));
  const versions = ['1.0.0'];
  const server = createServer((req, res) => {
    const name = req.url.slice(1).split('?')[0];
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') { // one empty answer for each package asked about
      let body = '';
      req.on('data', (part) => { body += part; });
      req.on('end', () => res.end(JSON.stringify({ results: JSON.parse(body).queries.map(() => ({})) })));
      return;
    }
    if (!names.includes(name)) { res.statusCode = 404; return res.end('{}'); }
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

    mkdirSync(join(tmp, 'bin'));
    writeFileSync(join(tmp, 'bin/npm'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(tmp, 'bin/npm'), 0o755);
    writeFileSync(join(tmp, 'plan.json'), text);
    // Fails with a bad upgrade in place. From call number `hang` on it never ends.
    const tryIt = async (bad, { hang = Infinity, seconds = 3000 } = {}) => {
      const at = (file) => join(tmp, `${bad.join('')}-${hang}-${file}`);
      writeFileSync(at('calls'), '');
      writeFileSync(at('check.cjs'), `
        const fs = require('fs'), calls = ${JSON.stringify(at('calls'))};
        fs.appendFileSync(calls, '.');
        if (fs.readFileSync(calls, 'utf8').length >= ${hang}) setInterval(() => {}, 1000);
        else {
          const { packages } = JSON.parse(fs.readFileSync('package-lock.json'));
          process.exit(${JSON.stringify(bad)}.some((n) => packages['node_modules/' + n].version === '1.0.1') ? 1 : 0);
        }`);
      await run('bash', [script], { cwd: repo, timeout: 120_000, env: {
        PATH: `${join(tmp, 'bin')}:${process.env.PATH}`, HOME: tmp, RUNNER_TEMP: tmp, GITHUB_OUTPUT: at('output'), RESULTS_FILE: at('results.json'),
        PLAN_FILE: join(tmp, 'plan.json'), PLAN_SHA256: sha256, TARGET_PATH: '.', TEST_COMMAND: `node ${at('check.cjs')}`, RINGOSEC_TRY_SECONDS: `${seconds}`,
      } });
      const output = readFileSync(at('output'), 'utf8');
      assert.match(output, /^result=green$/m, output);
      const { upgrades, listed } = selectionFor(plan, /^index=(\d+)$/m.exec(output)[1], /^no-install=(.*)$/m.exec(output)[1], /^failed=(.*)$/m.exec(output)[1]);
      const results = JSON.parse(readFileSync(at('results.json'), 'utf8'));
      return {
        kept: upgrades.map((u) => u.name).join(''), why: Object.fromEntries(listed.map((u) => [u.name, u.reason])),
        tries: results.tried.length, ended: results.tried.at(-1).ended, blamed: results.upgrades.filter((u) => u.result === 'tests failed').map((u) => u.name).join(''),
      };
    };

    // One bad upgrade: all the others stay.
    const one = await tryIt(['e']);
    assert.equal(one.kept, 'abcdfg');
    assert.deepEqual(one.why, { e: 'left out: the tests did not pass with every upgrade together.' });
    assert.equal(one.blamed, 'e');
    assert.ok(one.tries <= 5, `${one.tries} sets tried`); // all, three halves, all but `e`

    // Two bad ones: those before the first of them stay.
    const later = 'left out: no larger set of upgrades passed the tests.';
    const two = await tryIt(['d', 'f']);
    assert.equal(two.kept, 'abc');
    assert.deepEqual(two.why, { d: 'left out: the tests failed with it added.', e: later, f: later, g: later });
    assert.equal(two.blamed, 'd');

    // Out of time after the first half passed (base, all twice, then `abc`): that half is the PR.
    const slow = await tryIt(['d', 'f'], { hang: 5, seconds: 30 });
    assert.equal(slow.kept, 'abc');
    assert.equal(slow.ended, 'out of time');
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
