// `ringosec init --fix` in an Angular project: `ng test` with Karma never ends. Real git repos in tmp. No network, no Angular.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const KARMA = '@angular-devkit/build-angular:karma';
const WARNS = /runs in watch mode, so it never ends[^]*\n {2}test-command: npx ng test --watch=false --browsers=ChromeHeadless\n/;
const angular = (...tests) => JSON.stringify({ projects: Object.fromEntries(tests.map((t, i) => [`secret-name-${i}`, { architect: { test: t } }])) });

function init(script, config, more = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'init-angular-'));
  made.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const files = { 'package.json': JSON.stringify({ scripts: { test: script } }), 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}', ...(config && { 'angular.json': config }), ...more };
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  const r = spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
}

test('ng test with a Karma builder: says it never ends and names a command that does', () => {
  for (const out of [
    init('ng test', angular({ builder: KARMA })),
    init('npx ng test --code-coverage', angular({ builder: '@angular/build:karma' }, { builder: KARMA })),
    init('ng test', angular({ builder: KARMA, options: { karmaConfig: 'karma.conf.js' } }), { 'karma.conf.js': 'module.exports = (c) => c.set({ singleRun: false });' }),
  ]) {
    assert.match(out, WARNS);
    assert.ok(!out.includes('secret-name'), out);
  }
});

test('ng test that ends, or may end: no hint', () => {
  const karma = angular({ builder: KARMA });
  for (const [script, config, more] of [
    ['ng test', angular({ builder: '@angular/build:unit-test' })],
    ['ng test', angular({ builder: '@angular/build:unit-test', options: { runner: 'karma' } })],
    ['ng test', angular({ builder: KARMA }, { builder: '@angular/build:unit-test' })],
    ['ng test', angular({ builder: KARMA, options: { watch: false } })],
    ['ng test', angular({ builder: KARMA, configurations: { ci: { watch: false } }, defaultConfiguration: 'ci' })],
    ['ng test', angular({ builder: KARMA, options: { karmaConfig: 'karma.conf.js' } }), { 'karma.conf.js': 'singleRun: !!process.env.CI' }],
    ['ng test', angular({ builder: KARMA, options: { karmaConfig: 'gone.js' } })],
    ['ng test', undefined],
    ['ng test', '{ not json'],
    ['ng test', '{}'],
    ['ng test --watch=false', karma],
    ['ng test --no-watch', karma],
    ['ng test --watch false', karma],
    ['ng test --configuration=ci', karma],
    ['ng test -c ci', karma],
    ['ng test & sleep 9', karma],
    ['ng testing', karma],
    ['node --test', karma],
  ]) assert.doesNotMatch(init(script, config, more), /watch mode|ng test/, `${script} ${config}`);
});
