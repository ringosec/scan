// `ringosec init --fix` says so when installing needs a login: the weekly test job gets no secret. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const CLI = resolve('src/cli.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

// `from`: where the lockfile got its one package. `npmrc`: the text of the project's .npmrc, if any.
function fix(from, npmrc) {
  const dir = made[made.push(mkdtempSync(join(tmpdir(), 'init-private-'))) - 1];
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
  writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"node --test"},"dependencies":{"@acme/ui":"1.0.0"}}');
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: { '': { dependencies: { '@acme/ui': '1.0.0' } }, 'node_modules/@acme/ui': { version: '1.0.0', resolved: from } },
  }));
  if (npmrc !== undefined) writeFileSync(join(dir, '.npmrc'), npmrc);
  git('add', 'package-lock.json');
  const r = spawnSync('node', [CLI, 'init', '--fix', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(dir, '.github/workflows/ringosec-fix.yml')));
  return r.stdout + r.stderr;
}
const PRIVATE = /installs packages that need a login.*no secret.*cannot open a fix PR here yet/s;
const GITHUB = 'https://npm.pkg.github.com/download/@acme/ui/1.0.0/abc';
const OTHER = 'https://npm.acme.test/ui-1.0.0.tgz';
const PUBLIC = 'https://registry.npmjs.org/@acme/ui/-/ui-1.0.0.tgz';
const TOKEN = '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n';

test('a login line and a package from that host: the warning, before the next steps', () => {
  const out = fix(GITHUB, `@acme:registry=https://npm.pkg.github.com\n${TOKEN}`);
  assert.match(out, PRIVATE);
  assert.ok(out.search(PRIVATE) < out.indexOf('Nothing was committed'));
  assert.doesNotMatch(out, /pkg\.github\.com|NODE_AUTH_TOKEN/);
});

test('GitHub Packages asks for a login for every package: the lockfile alone is enough', () => {
  for (const npmrc of ['@acme:registry=https://npm.pkg.github.com\n', undefined]) {
    const out = fix(GITHUB, npmrc);
    assert.match(out, PRIVATE);
    assert.doesNotMatch(out, /pkg\.github\.com/);
  }
});

test('the other two kinds of login, on a host with a port and a path', () => {
  for (const key of ['_auth', '_password']) {
    assert.match(fix('https://npm.acme.test:8443/repo/ui-1.0.0.tgz', `//npm.acme.test:8443/repo/:${key} = "c2VjcmV0"\n`), PRIVATE);
  }
});

test('nothing new without both parts, or for the public registry', () => {
  const plain = fix(PUBLIC);
  assert.doesNotMatch(plain, PRIVATE);
  assert.equal(fix(PUBLIC, TOKEN), plain, 'no package from the host with the login');
  assert.equal(fix(OTHER), plain, 'another host, no .npmrc');
  assert.equal(fix(OTHER, 'save-exact=true\n'), plain, 'another host, no login line');
  assert.equal(fix(OTHER, '# //npm.acme.test/:_authToken=${NPM_TOKEN}\n'), plain, 'the login line is a comment');
  assert.equal(fix(GITHUB.replace('.com/', '.com.example.org/')), plain, 'a host that only contains the name');
  assert.equal(fix(PUBLIC, '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n'), plain, 'npmjs with public packages');
});

test('a token written in plain is never shown', () => {
  const out = fix(GITHUB, '//npm.pkg.github.com/:_authToken=not-a-real-token-123\n');
  assert.match(out, PRIVATE);
  assert.doesNotMatch(out, /not-a-real-token-123/);
});
