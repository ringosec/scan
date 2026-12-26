// How `ringosec fix` starts npm. The platform and PATH are passed in, so the Windows cases run anywhere.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { npmStart } from '../src/fix/resolve.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'npm start-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
function install(name) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, 'node_modules/npm/bin'), { recursive: true });
  writeFileSync(join(dir, 'npm.cmd'), '');
  writeFileSync(join(dir, 'node_modules/npm/bin/npm-cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  return dir;
}

test('on Windows node runs the first npm on PATH, and every argument arrives whole', () => {
  const first = install('Program Files & more');
  const path = [join(tmp, 'none'), first, install('second')].join(';');
  const args = ['install', `--cache=${join(tmp, 'a & b')}`, 'x@^1.0.0'];
  const [program, all] = npmStart(args, 'win32', path);
  assert.equal(program, process.execPath);
  assert.equal(all[0], join(first, 'node_modules/npm/bin/npm-cli.js'));
  assert.deepEqual(JSON.parse(execFileSync(program, all, { encoding: 'utf8' })), args);
});

test('without npm on PATH it says so, and a relative PATH entry is never used', () => {
  const here = relative(process.cwd(), install('here'));
  for (const path of [undefined, '', join(tmp, 'none'), `.;${here}`]) assert.throws(() => npmStart(['ci'], 'win32', path), /^Error: npm was not found on PATH/, String(path));
});

test('elsewhere the call is npm itself', () => {
  for (const platform of ['linux', 'darwin']) assert.deepEqual(npmStart(['ci', 'a & b'], platform, '/bin'), ['npm', ['ci', 'a & b']]);
});
