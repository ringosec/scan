// A slow regex and a check-then-use need an attacker. A script its owner runs by hand has none.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scan } from '../src/engine.mjs';

const REDOS = 'secure-coding/no-redos-vulnerable-regex';
const TOCTOU = 'node-security/no-toctou-vulnerability';
const SLOW = '/^(a+)+$/.test';
const DROP = "import fs from 'node:fs';\nconst drop = (file) => { if (fs.existsSync(file)) fs.unlinkSync(file); };\n";

const files = {
  'local-slow.mjs': `import fs from 'node:fs';\nconsole.log(${SLOW}(fs.readFileSync('notes.md', 'utf8')));\n`,
  'local-drop.mjs': `${DROP}drop('old.txt');\n`,
  'cli.mjs': `#!/usr/bin/env node\n${DROP}export const slow = (s) => ${SLOW}(s);\ndrop(process.argv[2]);\n`,
  'local-eval.mjs': 'const run = (x) => eval(x);\nrun(process.argv[2]);\n',
  'lib.mjs': `${DROP}export const slow = (s) => ${SLOW}(s);\nexport { drop };\n`,
  'lib.cjs': `module.exports = (s) => ${SLOW}(s);\n`,
  'server.mjs': `import http from 'node:http';\nhttp.createServer((q, res) => res.end(String(${SLOW}(q.url)))).listen(80);\n`,
  'bin-server.mjs': `#!/usr/bin/env node\nimport http from 'node:http';\nhttp.createServer((q, res) => res.end(String(${SLOW}(q.url)))).listen(80);\n`,
  'route.js': `import { app } from './lib.mjs';\napp.get('/', (req, res) => res.send(${SLOW}(req.query.q)));\n`,
};

test('the two rules stay quiet in local scripts and still fire where outside input can arrive', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-local-')));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: dir, timeout: 30_000 });
    const r = await scan(dir);
    const flagged = (rule) => [...new Set(r.findings.filter((f) => f.rule === rule).map((f) => f.file))].sort();
    assert.deepEqual(flagged(REDOS), ['bin-server.mjs', 'lib.cjs', 'lib.mjs', 'route.js', 'server.mjs']);
    assert.deepEqual(flagged(TOCTOU), ['lib.mjs']);
    assert.equal(r.byRule[REDOS], 5, 'the counts leave them out too');
    assert.ok(r.findings.some((f) => f.file === 'local-eval.mjs'), 'other rules still check local scripts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
