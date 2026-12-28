// With fail-on: finding the scan step fails, and the findings must still reach the Security tab.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { init } from '../src/init.mjs';

const ACTION = fileURLToPath(new URL('../dist/index.mjs', import.meta.url));
const SCAN = '.github/workflows/ringosec.yml';
const BLOCK = readFileSync('docs/commands.md', 'utf8').split('```yaml\n').slice(1).map((b) => b.split('\n```')[0]).find((b) => b.includes('upload-sarif'));

function repo(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-sarif-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
  return dir;
}

function written(t) {
  const dir = repo(t);
  assert.equal(init(dir).code, 0);
  return { dir, text: readFileSync(join(dir, SCAN), 'utf8') };
}

const permissions = (text) => [...text.matchAll(/^\s+(actions|contents|security-events): (\w+)/gm)].map((m) => `${m[1]}: ${m[2]}`);
const upload = (text) => text.slice(text.indexOf('github/codeql-action/upload-sarif'));

test('the upload step runs after a failed scan, and only when there is a file', (t) => {
  for (const text of [BLOCK, written(t).text]) {
    assert.match(upload(text), /^ +if: \$\{\{ !cancelled\(\) && steps\.scan\.outputs\.sarif \}\}$/m);
    assert.match(text, /^ +id: scan$/m);
  }
});

test('an upload that fails, as it does without code scanning, does not fail the job', (t) => {
  for (const text of [BLOCK, written(t).text]) assert.match(upload(text), /^ +continue-on-error: true$/m);
});

test('docs/commands.md shows the same permissions as init writes', (t) => {
  const job = written(t).text.split('\njobs:')[1];
  assert.deepEqual(permissions(job), ['actions: read', 'contents: read', 'security-events: write']);
  assert.deepEqual(permissions(BLOCK), permissions(job));
});

function run(t, files, env = {}) {
  const dir = repo(t, files);
  const output = join(dir, '.git', 'output');
  writeFileSync(output, '');
  const r = spawnSync(process.execPath, [ACTION], {
    encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: output, ...env },
  });
  return { ...r, sarif: JSON.parse(readFileSync(join(dir, 'ringosec.sarif'), 'utf8')), output: readFileSync(output, 'utf8') };
}

test('a failing scan still names its file, with the path written as a URI', (t) => {
  const r = run(t, { 'app/my page/a#1.js': 'eval(process.argv[2]);\n' }, { 'INPUT_FAIL-ON': 'finding' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.output, /^sarif=.+ringosec\.sarif$/m);
  const uris = r.sarif.runs[0].results.map((x) => x.locations[0].physicalLocation.artifactLocation.uri);
  assert.ok(uris.length);
  assert.deepEqual([...new Set(uris)], ['app/my%20page/a%231.js']);
  assert.match(r.stdout, /^::warning file=app\/my page\/a#1\.js,/m, 'the annotation keeps the real path');
});

test('fail-on: none does not fail, and a clean repo passes with finding', (t) => {
  assert.equal(run(t, { 'a.js': 'eval(process.argv[2]);\n' }).status, 0);
  const clean = run(t, { 'a.js': 'export const a = 1;\n' }, { 'INPUT_FAIL-ON': 'finding' });
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(clean.sarif.runs[0].results, []);
});

test('init again: turning on fail-on is your setting; a missing condition is shown', (t) => {
  const { dir, text } = written(t);
  writeFileSync(join(dir, SCAN), text.replace('fail-on: none', 'fail-on: finding'));
  const mine = init(dir);
  assert.equal(mine.code, 0, mine.out);
  assert.match(mine.out, /only your own settings or comments differ/);

  writeFileSync(join(dir, SCAN), text.replace(/^ +if: \$\{\{ !cancelled\(\).*\n/m, ''));
  const old = init(dir);
  assert.equal(old.code, 2);
  assert.match(old.out, /^\+ +if: \$\{\{ !cancelled\(\)/m);
  assert.doesNotMatch(old.out, /^-(?!--)/m, 'nothing of yours is called wrong');
});
