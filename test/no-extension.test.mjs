// A Node program without a file extension, such as Express's bin/www, is scanned like any other file.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const SHELL = 'exec("ls " + process.argv[2]);\n';
const BAD = `const { exec } = require("child_process");\n${SHELL}`;
const NODE = `#!/usr/bin/env node\n${BAD}`;

function inRepo(files, use, { executable = [], links = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'no-extension-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, timeout: 30_000 });
  try {
    for (const [name, body] of Object.entries({ 'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}', ...files })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    for (const [name, target] of Object.entries(links)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      symlinkSync(target, join(dir, name));
    }
    git('init', '-q');
    git('add', '-A', '-f');
    for (const name of executable) git('update-index', '--chmod=+x', name);
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const cli = (dir, ...args) => spawnSync('node', [resolve('src/cli.mjs'), 'scan', dir, ...args], { encoding: 'utf8', timeout: 60_000 });
const code = (dir) => JSON.parse(cli(dir, '--json').stdout).code;
const where = (c) => [...new Set(c.findings.map((f) => `${f.file}:${f.line}`))].sort();

test('bin/www with a node first line is scanned, and --sarif names it', () => inRepo({ 'bin/www': NODE }, (dir) => {
  const c = code(dir);
  assert.equal(c.files, 1);
  assert.deepEqual(where(c), ['bin/www:3']);
  const sarif = join(dir, 'out.sarif');
  cli(dir, '--sarif', sarif);
  const uris = JSON.parse(readFileSync(sarif, 'utf8')).runs[0].results.map((r) => r.locations[0].physicalLocation.artifactLocation.uri);
  assert.ok(uris.length && uris.every((u) => u === 'bin/www'), String(uris));
}));

test('an executable file outside bin is taken, with each of the named runtimes', () => {
  const first = ['#!/usr/local/bin/node', '#!/usr/bin/env bun', '#!/usr/bin/env -S deno run --allow-run', '#!/usr/bin/env tsx', '#!/usr/bin/env -S NODE_ENV=production node --no-warnings'];
  const files = Object.fromEntries(first.map((line, i) => [`tools/t${i}`, `${line}\n${BAD}`]));
  inRepo(files, (dir) => assert.deepEqual(where(code(dir)), first.map((_, i) => `tools/t${i}:3`)), { executable: Object.keys(files) });
});

test('a CommonJS program and a TypeScript one both parse', () => inRepo({
  'bin/cjs': `#!/usr/bin/env node\n${BAD}if (!process.argv[2]) return;\n`,
  'bin/typed': `#!/usr/bin/env tsx\nimport { exec } from "node:child_process";\nconst a: string = process.argv[2];\nexec("ls " + a);\n`,
}, (dir) => {
  const c = code(dir);
  assert.equal(c.files, 2);
  assert.deepEqual(c.unparsed ?? [], []);
  assert.deepEqual(where(c), ['bin/cjs:3', 'bin/typed:4']);
}));

test('left alone: a shell script, no first line, a link, no executable bit outside bin, a left out folder', () => inRepo({
  'a.js': 'export const a = 1;\n',
  'bin/sh': `#!/bin/sh\n# run by node\n${SHELL}`,
  'bin/env-sh': `#!/usr/bin/env bash\n${SHELL}`,
  'bin/plain': BAD,
  'bin/later': `\n${NODE}`,
  'tools/no-bit': NODE,
  'bin/x.sh': NODE,
  'dist/bin/www': NODE,
}, (dir) => {
  const c = code(dir);
  assert.equal(c.files, 1);
  assert.deepEqual(c.findings, []);
  assert.equal(c.skipped, 1);
}, { links: { 'bin/link': '../tools/no-bit' } }));

test('a program run by hand gets no slow-regex finding; one that takes requests does', () => {
  const slow = 'const bad = /^(a+)+$/;\nbad.test(process.argv[2]);\n';
  inRepo({ 'bin/hand': `#!/usr/bin/env node\n${slow}`, 'bin/www': `#!/usr/bin/env node\n${slow}require("http").createServer((req) => bad.test(req.url)).listen(3000);\n` }, (dir) => {
    assert.deepEqual([...new Set(code(dir).findings.filter((f) => f.rule === 'secure-coding/no-redos-vulnerable-regex').map((f) => f.file))], ['bin/www']);
  });
});
