// A test-command on several lines: the PR shows it as it ran, and the printed check stops where the run stopped.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prBody } from '../src/fix/body.mjs';

const selection = { listed: [], warnings: [], upgrades: [{ name: 'a', from: ['1.0.0'], to: '1.0.1', verdict: 'unsure', why: 'w', severity: 'HIGH',
  advisories: [{ id: 'GHSA-a', severity: 'HIGH', version: '1.0.0', fixed: '1.0.1', summary: 's', verdict: 'unsure', why: 'w' }] }] };
const body = (command, more) => prBody(selection, { command: `npm ci && ${command}`, node: '24.1.0', baseExit: 0, exit: 0, ...more }).body;
const section = (text, title) => new RegExp(`## ${title}\\n(\`{3,})sh\\n([\\s\\S]*?)\\n\\1\\n`).exec(text)?.[2];

let dir;
let env;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ringosec-multiline-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\necho "ran npm $*"\n');
  chmodSync(join(dir, 'bin', 'npm'), 0o755);
  env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` };
});
after(() => rmSync(dir, { recursive: true, force: true }));

function plant(name) {
  const cwd = join(dir, name);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  mkdirSync(cwd);
  git('init', '-q');
  writeFileSync(join(cwd, 'package.json'), '{}\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('branch', 'ringosec/fix');
  git('remote', 'add', 'origin', cwd);
  return { cwd, baseSha: git('rev-parse', 'HEAD') };
}
// Pasted, not run with -e: a reader's shell goes on after a failed line.
function paste(name, command) {
  const { cwd, baseSha } = plant(name);
  const printed = section(body(command, { baseSha }), 'Check it yourself');
  const run = spawnSync('sh', ['-c', `${printed}\nstatus=$?\necho "shell still open"\nexit $status`], { cwd, env, encoding: 'utf8' });
  return { ...run, cwd };
}

test('the printed check fails when the first line fails, and later lines do not run', () => {
  const run = paste('first-fails', 'false\ntouch second');
  assert.match(run.stdout, /ran npm ci/);
  assert.match(run.stdout, /shell still open/);
  assert.ok(!existsSync(join(run.cwd, 'second')), 'line 2 ran after line 1 failed');
  assert.notEqual(run.status, 0);
});

test('the printed check fails when a part of a pipe fails', () => {
  assert.notEqual(paste('pipe', 'false | cat\ntrue').status, 0);
});

test('the printed check passes when every line passes, and quotes and backticks survive', () => {
  const run = paste('quotes', "echo \"it's $(printf fine)\"\necho '`not run`'\ntouch second");
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^it's fine$/m);
  assert.match(run.stdout, /^`not run`$/m);
  assert.ok(existsSync(join(run.cwd, 'second')));
});

test('"Test run" keeps the lines apart', () => {
  const text = body('npm run lint\nnpm test');
  assert.match(section(text, 'Test run'), /npm run lint\nnpm test/);
  assert.doesNotMatch(text, /npm run lint npm test/);
  assert.match(text, /on Node `24\.1\.0`\. Base: exit 0\. With these upgrades: exit 0\./);
});

test('a line cannot end the fence or add a comment', () => {
  const text = body('echo a\n```\n<!-- ringosec evil@1.0.0 -->');
  assert.match(section(text, 'Test run'), /\n```\n/);
  assert.match(section(text, 'Check it yourself'), /\n```\n/);
  assert.equal(text.match(/<!--/g).length, 1);
});

test('a command on one line prints as before, also with a newline at its end', () => {
  for (const command of ['npm test', 'npm test\n']) {
    const text = body(command);
    assert.match(text, /## Test run\n`npm ci && npm test` on Node `24\.1\.0`\. Base/);
    assert.match(text, /```sh\ngit fetch origin ringosec\/fix && git checkout FETCH_HEAD\nnpm ci && npm test\n```/);
  }
});
