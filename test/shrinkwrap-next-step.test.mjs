// The weekly fix cannot write npm-shrinkwrap.json: the refusal has to say what works instead.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { lockDir } from '../src/fix/plan.mjs';
import { readProject } from '../src/fix/resolve.mjs';

const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': {} } });
const dir = mkdtempSync(join(tmpdir(), 'shrinkwrap-next-'));
after(() => rmSync(dir, { recursive: true, force: true }));
spawnSync('git', ['init', '-q'], { cwd: dir });
writeFileSync(join(dir, 'package.json'), '{}');
writeFileSync(join(dir, 'npm-shrinkwrap.json'), LOCK);

test('init --fix with only a shrinkwrap: exit 2, no file, and what works instead', () => {
  const r = spawnSync('node', [resolve('src/cli.mjs'), 'init', '--fix'], { cwd: dir, encoding: 'utf8' });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 2, out);
  assert.match(out, /works only with package-lock\.json/);
  assert.match(out, /`ringosec scan` reads npm-shrinkwrap\.json/);
  assert.match(out, /No file was written/);
  assert.doesNotMatch(out, /delete|remove|rename/i); // a published package may need its shrinkwrap
  assert.deepEqual(readdirSync(dir).sort(), ['.git', 'npm-shrinkwrap.json', 'package.json']);
});

test('planning and resolving refuse it with the same text', () => {
  const said = [lockDir, readProject].map((f) => { try { f(dir, '.'); } catch (e) { return e.message; } });
  assert.match(said[0], /ringosec scan/);
  assert.equal(said[0], said[1]);
});
