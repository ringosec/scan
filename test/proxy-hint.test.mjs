// Node ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 is set, so a check that cannot reach its host says so.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { proxyHint } from '../src/advisories.mjs';

const REFUSED = 'http://127.0.0.1:9';
const PROXY = 'http://user:s3cret@proxy.invalid:8080';
const HINT = /NODE_USE_ENV_PROXY=1/;
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy|^NODE_/i.test(k)));

function scan(env) {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-hint-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"a","version":"1.0.0","dependencies":{"alpha":"1.0.0"}}');
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'a', version: '1.0.0', lockfileVersion: 3, packages: {
    '': { name: 'a', version: '1.0.0', dependencies: { alpha: '1.0.0' } }, 'node_modules/alpha': { version: '1.0.0' } } }));
  const r = spawnSync(process.execPath, [resolve('src/cli.mjs'), 'scan', dir], { encoding: 'utf8', env: { ...CLEAN, RINGOSEC_OSV_URL: REFUSED, ...env } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout + r.stderr, /cannot reach OSV/);
  return r.stdout + r.stderr;
}

function hook(env) {
  const input = JSON.stringify({ tool_input: { command: 'npm install alpha@1.0.0' }, cwd: tmpdir() });
  const r = spawnSync(process.execPath, ['src/hook/main.mjs'], { input, encoding: 'utf8', env: { ...CLEAN, RINGOSEC_OSV_URL: REFUSED, RINGOSEC_REGISTRY_URL: REFUSED, ...env } });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /registry did not answer/);
  return r.stdout;
}

for (const [name, run] of Object.entries({ scan, hook })) {
  test(`${name}: names the setting when a proxy is configured, and never the proxy address`, () => {
    for (const key of ['HTTPS_PROXY', 'https_proxy']) {
      const out = run({ [key]: PROXY });
      assert.equal(out.match(new RegExp(HINT, 'g'))?.length >= 1, true, out);
      assert.doesNotMatch(out, /s3cret|proxy\.invalid/);
    }
  });
  test(`${name}: no hint without a proxy`, () => assert.doesNotMatch(run({}), HINT));
}

test('no hint once Node uses the proxy', () => {
  assert.equal(proxyHint({ HTTPS_PROXY: PROXY, NODE_USE_ENV_PROXY: '1' }), '');
  assert.equal(proxyHint({ HTTPS_PROXY: PROXY, NODE_OPTIONS: '--use-env-proxy' }), '');
});

test('an older Node, which ignores the setting, is told which version reads it', () => {
  const at = (node) => proxyHint({ HTTPS_PROXY: PROXY }, node);
  for (const node of ['20.19.0', '22.20.0', '23.11.0']) assert.match(at(node), /Node 22\.21 or 24/, node);
  for (const node of ['22.21.0', '24.0.0', '26.1.0']) assert.doesNotMatch(at(node), /22\.21/, node);
});
