// The README's `npm install -g github:ringosec/scan`: the same git install, of the working tree, into a temporary prefix.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Under `npm test` the outer npm's settings are in the environment; a user's shell has none of them.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('npm_')));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const commit = (cwd) => {
  git(cwd, 'init', '-q');
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'test');
};

test('a git install gives a ringosec command that finds a planted eval', { timeout: 900_000 }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'scan-install-'));
  try {
    // npm can only install a commit, so the working tree gets one of its own.
    const source = join(tmp, 'source');
    for (const file of git('.', 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0')) {
      if (file && existsSync(file)) cpSync(file, join(source, file));
    }
    commit(source);

    const prefix = join(tmp, 'prefix');
    const install = spawnSync('npm', ['install', '-g', '--allow-git=all', '--prefix', prefix, '--no-audit', '--no-fund', `git+${pathToFileURL(source)}`],
      { cwd: tmp, env, encoding: 'utf8', timeout: 600_000 });
    assert.equal(install.status, 0, `npm install failed (${install.signal ?? install.status}):\n${install.stderr}`);

    const repo = join(tmp, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'a.js'), 'export const run = (input) => eval(input);\n');
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
    commit(repo);

    // No packages in the lockfile, so nothing is sent; the address makes sure of it.
    const run = spawnSync(join(prefix, 'bin', 'ringosec'), ['scan', repo, '--json'],
      { env: { ...env, RINGOSEC_OSV_URL: 'http://127.0.0.1:9' }, encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 1, run.stderr || run.stdout || String(run.error));
    const { findings } = JSON.parse(run.stdout).code;
    assert.ok(findings.some((f) => f.file === 'a.js' && f.line === 1 && /eval/.test(f.rule)), run.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
