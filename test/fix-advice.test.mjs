// The scan's last line names `ringosec init --fix` only where that command would write the weekly fix, and never writes it itself.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const made = [];
let server, url;
before(async () => {
  // A package is named after the advisories it has: "fix", "nofix" or "clean".
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => ({ vulns: q.package.name === 'clean' || (q.package.name === 'fix' && q.version === '2.0.0') ? [] : [{ id: q.package.name }] })) }));
    const id = req.url.split('/').pop();
    const events = [{ introduced: '0' }, ...(id === 'fix' ? [{ fixed: '2.0.0' }] : [])];
    res.end(JSON.stringify({ id, summary: 'bad', affected: [{ package: { ecosystem: 'npm', name: id }, ranges: [{ type: 'SEMVER', events }] }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const manifest = (name) => JSON.stringify({ dependencies: { [name]: '^1.0.0' } });
const npm = (name) => ({
  'package.json': manifest(name),
  'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { [name]: '^1.0.0' } }, [`node_modules/${name}`]: { version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz` } } }),
});
const pnpm = (name) => ({
  'package.json': manifest(name),
  'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      ${name}:\n        specifier: ^1.0.0\n        version: 1.0.0\n\npackages:\n\n  ${name}@1.0.0:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  ${name}@1.0.0: {}\n`,
});
const yarn = (name) => ({
  'package.json': manifest(name),
  'yarn.lock': `# yarn lockfile v1\n\n\n${name}@^1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/${name}/-/${name}-1.0.0.tgz#0"\n`,
});
const GITHUB = 'https://github.com/o/r.git', FIX = '.github/workflows/ringosec-fix.yml';
const SET_UP = { [FIX]: 'jobs:\n  fix:\n    uses: ringosec/scan/.github/workflows/fix.yml@v1\n' };

async function next(files, origin, folder = '.', report) {
  const dir = mkdtempSync(join(tmpdir(), 'fix-advice-'));
  made.push(dir);
  for (const [name, body] of Object.entries({ 'a.js': 'export const a = 1;\n', ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (origin) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  const out = await new Promise((done) => execFile('node', [resolve('src/cli.mjs'), 'scan', '.'], { cwd: join(dir, folder), env: { ...process.env, RINGOSEC_OSV_URL: url }, timeout: 60_000 }, (e, stdout) => done(stdout)));
  assert.equal(existsSync(join(dir, FIX)), FIX in files, 'the scan writes no workflow');
  if (report) assert.match(out, report);
  const line = out.trimEnd().split('\n').at(-1);
  assert.match(line, /^Next: \S/, out);
  // The advice and the command agree: it is named exactly where it writes the file.
  if (!(FIX in files)) {
    const ran = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix'], { cwd: join(dir, folder), encoding: 'utf8', timeout: 60_000 });
    assert.equal(ran.status === 0 && existsSync(join(dir, FIX)), /init --fix/.test(line), ran.stdout + ran.stderr);
  }
  return line;
}

const STARTS = { fix: /^Next: upgrade the packages above/, nofix: /^Next: no fixed version is published yet/, clean: /^Next: keep it that way: run `ringosec init/ };
for (const [name, starts] of Object.entries(STARTS)) {
  for (const [where, files, origin] of [
    ['pnpm', pnpm(name), GITHUB],
    ['Yarn', yarn(name), GITHUB],
    ['a gitlab.com origin', npm(name), 'https://gitlab.com/o/r.git'],
    ['already set up', { ...npm(name), ...SET_UP }, GITHUB],
  ]) {
    test(`${name}, ${where}: init --fix is not named`, async () => {
      const line = await next(files, origin);
      assert.match(line, starts);
      assert.doesNotMatch(line, /init --fix/);
    });
  }
  for (const [where, origin] of [['on github.com', GITHUB], ['with no origin', null]]) {
    test(`${name}, npm ${where}: init --fix is named`, async () => {
      const line = await next(npm(name), origin);
      assert.match(line, starts);
      assert.match(line, /`ringosec init --fix`/);
    });
  }
}

test('a project in a folder: init --fix is named, as it works there', async () => {
  assert.match(await next(Object.fromEntries(Object.entries(npm('fix')).map(([k, v]) => [`web/${k}`, v])), GITHUB, 'web'), /`ringosec init --fix`/);
});

// "my-fix": "npm:fix@^1.0.0" installs fix as my-fix. The weekly fix leaves aliases out, so they get no promise.
const project = (dependencies, installed) => ({
  'package.json': JSON.stringify({ dependencies }),
  'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies }, ...installed } }),
});
const ALIAS = { 'node_modules/my-fix': { name: 'fix', version: '1.0.0' } };
test('only an alias can be fixed: its name in package.json is shown, and init --fix is not named', async () => {
  const files = project({ 'my-fix': 'npm:fix@^1.0.0' }, ALIAS);
  const dir = mkdtempSync(join(tmpdir(), 'fix-advice-'));
  made.push(dir);
  for (const [name, body] of Object.entries({ 'a.js': 'export const a = 1;\n', ...files })) writeFileSync(join(dir, name), body);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', GITHUB], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  const out = await new Promise((done) => execFile('node', [resolve('src/cli.mjs'), 'scan', '.'], { cwd: dir, env: { ...process.env, RINGOSEC_OSV_URL: url }, timeout: 60_000 }, (e, stdout) => done(stdout)));
  assert.match(out, /  fix@1\.0\.0 as my-fix  fix  fixed in 2\.0\.0 major  direct  bad\n/);
  assert.match(out, /^Next: upgrade the packages above/m);
  assert.doesNotMatch(out, /init --fix/);
});
for (const [where, dependencies, installed, report] of [
  ['an alias beside the same package under its own name', { fix: '^1.0.0', 'my-fix': 'npm:fix@^1.0.0' }, { ...ALIAS, 'node_modules/fix': { version: '1.0.0' } }, /  fix@1\.0\.0 as my-fix  /],
  ['an alias beside another version of it', { fix: '^1.0.0', 'my-fix': 'npm:fix@^1.0.0' }, { ...ALIAS, 'node_modules/fix': { version: '1.1.0' } }, /  fix@1\.1\.0  fix  /],
  ['a package that an alias brings in', { 'my-clean': 'npm:clean@^1.0.0' }, { 'node_modules/my-clean': { name: 'clean', version: '1.0.0', dependencies: { fix: '^1.0.0' } }, 'node_modules/fix': { version: '1.0.0' } }, /  fix@1\.0\.0  fix  .*  via my-clean  /],
]) {
  test(`${where}: init --fix is still named`, async () => {
    assert.match(await next(project(dependencies, installed), GITHUB, '.', report), /`ringosec init --fix`/);
  });
}

const job = (name, path, setting) => `  ${name}:\n    uses: ringosec/scan/.github/workflows/fix.yml@v1\n    with:\n      path: ${path}\n${setting ? `      ${setting}\n` : ''}`;
const DRY = /weekly fix here is still a dry run[^]*change `dry-run` to false in \.github\/workflows\/ringosec-fix\.yml/;
for (const [where, jobs, said, name = 'fix'] of [
  ['in dry run', job('fix', '.', 'dry-run: true'), true],
  ['in dry run, with a comment', job('fix', '.', 'dry-run: true # for now'), true],
  ['with dry-run false', job('fix', '.', 'dry-run: false'), false],
  ['without dry-run', job('fix', '.'), false],
  ['with an expression', job('fix', '.', 'dry-run: ${{ vars.DRY }}'), false],
  ['where only the job of another folder is a dry run', job('fix', '.', 'dry-run: false') + job('web', 'web', 'dry-run: true'), false],
  ['with a second job here that is not a dry run', job('fix', '.', 'dry-run: true') + job('two', '.', 'dry-run: false'), false],
  ['in dry run, with no fixed version out', job('fix', '.', 'dry-run: true'), false, 'nofix'],
]) {
  test(`the weekly fix is set up ${where}: the scan ${said ? 'says it opens no pull request' : 'says nothing about it'}`, async () => {
    const line = await next({ ...npm(name), [FIX]: `jobs:\n${jobs}` }, GITHUB);
    assert.match(line, STARTS[name]);
    (said ? assert.match : assert.doesNotMatch)(line, said ? DRY : /dry.run/);
  });
}

test('the weekly fix of a project in a folder is in dry run: the scan there says so', async () => {
  const files = Object.fromEntries(Object.entries(npm('fix')).map(([k, v]) => [`web/${k}`, v]));
  assert.match(await next({ ...files, [FIX]: `jobs:\n${job('fix', 'web', 'dry-run: true')}` }, GITHUB, 'web'), DRY);
});
