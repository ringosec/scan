// "Check it yourself" in the PR body: the printed commands work for a project in a subfolder.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prBody } from '../src/fix/body.mjs';

const INDEX = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const COMMAND = 'pwd && test -f package-lock.json';
const NASTY = "my app/it's $(touch pwned) `touch pwned`;#";
const upgrade = (at = {}) => ({ name: 'a', from: ['1.0.0'], to: '1.0.1', verdict: 'unsure', why: 'no reachability verdict', severity: 'HIGH',
  advisories: [{ id: 'GHSA-a', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'unsure', why: 'no reachability verdict', ...at }] });
const selection = (at) => ({ upgrades: [upgrade(at)], listed: [], warnings: [] });
const section = (body) => /## Check it yourself\n(`{3,})sh\n([\s\S]*?)\n\1\n(.*)/.exec(body);

let dir;
before(() => { dir = mkdtempSync(join(tmpdir(), 'ringosec-check-path-')); });
after(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

// A clone whose origin holds the fix branch, with the project in `folder`.
function plant(name, folder) {
  const work = join(dir, name);
  const put = (version) => {
    mkdirSync(join(work, folder), { recursive: true });
    for (const file of ['package.json', 'package-lock.json']) writeFileSync(join(work, folder, file), `{"version":"${version}"}\n`);
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', version);
  };
  mkdirSync(work);
  git(work, 'init', '-q');
  put('1.0.0');
  const baseSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-qb', 'ringosec/fix');
  put('1.0.1');
  git(work, 'checkout', '-q', baseSha);
  git(work, 'remote', 'add', 'origin', work);
  return { work, baseSha };
}

for (const [name, folder] of [['web', 'web'], ['nasty', NASTY], ['dash', '-web'], ['root', '']]) {
  test(`the printed commands show the changed lockfile: ${name}`, () => {
    const { work, baseSha } = plant(name, folder);
    const { body } = prBody(selection(), { command: COMMAND, baseSha, folder });
    const out = execFileSync('sh', ['-ec', section(body)[2]], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /^\+\{"version":"1\.0\.1"\}$/m);
    assert.match(out, /^diff --git .*package-lock\.json/m);
    assert.ok(!existsSync(join(work, 'pwned')) && !existsSync(join(work, folder, 'pwned')), 'the folder name ran as a command');
  });
}

test('a control character in the folder name cannot end the quotes', () => {
  const { body } = prBody(selection(), { command: 'true', folder: "a\u001b['; touch pwned; '" });
  const line = section(body)[2].split('\n').find((l) => l.startsWith('cd '));
  try { execFileSync('sh', ['-c', line], { cwd: dir, stdio: 'ignore' }); } catch { /* no such folder */ }
  assert.ok(!existsSync(join(dir, 'pwned')));
});

test('file:line links are named only when the body has one', () => {
  const run = { repo: 'o/r', baseSha: 'b'.repeat(40) };
  assert.equal(section(prBody(selection(), run).body)[3], 'Open each advisory link for the fixed version.');
  assert.match(section(prBody(selection({ file: 'src/x.js', line: 3 }), run).body)[3], /^Open each file:line link above; /);
  assert.equal(section(prBody(selection({ file: 'src/x.js', line: 3 }), {}).body)[3], 'Open each advisory link for the fixed version.');
});

test('the open job takes the folder from the plan', () => {
  const lock = 'web/package-lock.json';
  const group = { 'web/package.json': '{}', [lock]: '{"lockfileVersion":3,"packages":{}}' };
  const text = JSON.stringify({ upgrades: [upgrade()], listed: [], warnings: [], group, leaveOneOut: [] });
  const file = join(dir, 'plan.json');
  writeFileSync(file, text);
  const out = execFileSync(process.execPath, [INDEX], { cwd: dirname(file), encoding: 'utf8', env: {
    PATH: process.env.PATH, RINGOSEC_MODE: 'open', RINGOSEC_PLAN_FILE: file, RINGOSEC_INDEX: '0', RINGOSEC_DRY_RUN: 'true',
    RINGOSEC_PLAN_SHA256: createHash('sha256').update(text).digest('hex'), GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'b'.repeat(40),
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '1', GITHUB_TOKEN: 'not-real',
  } });
  assert.match(out, /^cd web$/m);
});
