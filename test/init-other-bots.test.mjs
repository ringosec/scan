// `ringosec init --fix` in a repo that already has Dependabot or Renovate. Real git repos in tmp. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const PKG = { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }) };
function repo(files = {}, { track = true, prepare = () => {} } = {}) {
  const dir = made[made.push(mkdtempSync(join(tmpdir(), 'init-bots-'))) - 1];
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
  for (const [name, body] of Object.entries({ ...PKG, ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  prepare(dir);
  git('add', ...(track ? ['.'] : Object.keys(PKG)));
  return dir;
}
function fix(dir) {
  const r = spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
}
const dependabot = (...ecosystems) => `version: 2\nupdates:\n${ecosystems.map((e) => `  - package-ecosystem: ${e}\n    directory: /SECRET_TEXT\n    schedule:\n      interval: weekly\n`).join('')}`;
const lines = (out) => out.split('\n').filter((l) => l.includes('#next-to-dependabot-or-renovate'));
const plain = fix(repo());

test('Dependabot with npm: one line names the file and links to the section, and shows nothing from the file', () => {
  for (const [file, ecosystem] of [['.github/dependabot.yml', '"npm"'], ['.github/dependabot.yaml', 'npm # ours'], ['.github/dependabot.yml', "'npm'"]]) {
    const out = fix(repo({ [file]: dependabot('github-actions', ecosystem) }));
    assert.equal(lines(out).length, 1, out);
    assert.ok(lines(out)[0].includes(`\`${file}\``), lines(out)[0]);
    assert.doesNotMatch(out, /SECRET_TEXT/);
    assert.equal(out.replace(`${lines(out)[0]}\n\n`, ''), plain);
  }
});

test('Renovate: one line names the file', () => {
  for (const file of ['renovate.json', '.github/renovate.json5', '.renovaterc']) {
    const out = fix(repo({ [file]: '{ "extends": ["SECRET_TEXT"] }' }));
    assert.equal(lines(out).length, 1, out);
    assert.ok(lines(out)[0].includes(`\`${file}\``), lines(out)[0]);
    assert.doesNotMatch(out, /SECRET_TEXT/);
  }
});

test('both: still one line', () => {
  const out = fix(repo({ '.github/dependabot.yml': dependabot('npm'), 'renovate.json': '{}' }));
  assert.equal(lines(out).length, 1, out);
  assert.match(lines(out)[0], /`\.github\/dependabot\.yml` and `renovate\.json`/);
});

test('nothing to say: the output is the same byte for byte', () => {
  assert.equal(fix(repo({ '.github/dependabot.yml': dependabot('github-actions') })), plain, 'only github-actions');
  assert.equal(fix(repo({ '.github/dependabot.yml': `# package-ecosystem: npm\n${dependabot('docker')}` })), plain, 'npm only in a comment');
  assert.equal(fix(repo({ '.github/dependabot.yml': dependabot('npm') }, { track: false })), plain, 'not in git');
  assert.equal(fix(repo({}, { prepare: (dir) => { mkdirSync(join(dir, '.github')); symlinkSync('nowhere', join(dir, '.github/dependabot.yml')); } })), plain, 'cannot be read');
});

test('the link leads to a section that exists', () => {
  assert.match(readFileSync('docs/weekly-fix.md', 'utf8'), /^### Next to Dependabot or Renovate$/m);
  assert.match(lines(fix(repo({ 'renovate.json': '{}' })))[0], /https:\/\/github\.com\/ringosec\/scan\/blob\/main\/docs\/weekly-fix\.md#next-to-dependabot-or-renovate/);
});
