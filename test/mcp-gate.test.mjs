// The MCP rules cost up to half a scan, so a repo that never mentions MCP does not load them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import mcp from 'eslint-plugin-mcp-sdk-security';
import { scan } from '../src/engine.mjs';

// Counts how often ESLint starts an MCP rule: what really ran, not what the scan says it did.
let started = 0;
for (const rule of Object.values(mcp.configs.recommended.plugins['mcp-sdk-security'].rules)) {
  const create = rule.create;
  rule.create = function (...args) { started++; return create.apply(this, args); };
}

const EVAL = 'export const run = (x) => eval(x);\n';
const SERVER = `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { exec } from 'node:child_process';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
server.registerTool('run', { description: 'Run it', inputSchema: { cmd: z.string() } }, async ({ cmd }) => {
  exec(cmd);
  return { content: [] };
});
`;

async function inRepo(files, use, { git = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ringosec-gate-')));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    if (git) for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: root, timeout: 30_000 });
    started = 0;
    return await use(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('no mention of MCP: its rules do not run, the others do', () => inRepo({ 'a.js': EVAL, 'b.ts': EVAL, 'c.js': `if (process.env.SKIP) return;\n${EVAL.replace('export const run', 'exports.run')}` }, async (dir) => {
  const r = await scan(dir);
  assert.equal(started, 0);
  assert.equal(r.mcpRules, false);
  assert.deepEqual([...new Set(r.findings.map((f) => f.file))].sort(), ['a.js', 'b.ts', 'c.js']);
}));

test('a planted MCP server is still found', () => inRepo({ 'server.js': SERVER }, async (dir) => {
  const r = await scan(dir);
  assert.equal(r.mcpRules, true);
  assert.ok(r.byRule['mcp-sdk-security/no-command-injection-in-tool'], JSON.stringify(r.byRule));
}));

for (const [what, files, path = '.'] of [
  ['in any case, in any tracked file', { 'a.js': EVAL, 'README.md': 'Has a ModelContextProtocol server.\n' }],
  ['outside the scanned folder', { 'pkg/a.js': EVAL, 'package.json': '{"dependencies":{"fastmcp":"1"}}' }, 'pkg'],
]) {
  test(`a mention ${what} loads the rules`, () => inRepo(files, async (dir) => {
    assert.equal((await scan(join(dir, path))).mcpRules, true);
    assert.ok(started > 0);
  }));
}

test('a search that fails, or cannot read a file, loads the rules', async () => {
  await inRepo({ 'a.js': EVAL }, async (dir) => {
    assert.equal((await scan(dir, ['a.js'])).mcpRules, true);
    assert.ok(started > 0);
  }, { git: false });
  await inRepo({ 'a.js': EVAL, 'secret.txt': 'x' }, async (dir) => {
    chmodSync(join(dir, 'secret.txt'), 0);
    assert.equal((await scan(dir)).mcpRules, true);
  });
});

test('an inline disable that names an MCP rule is not a finding', () => inRepo({ 'a.js': '// eslint-disable-next-line mcp-sdk-security/no-ssrf-in-tool\nexport const a = 1;\n' }, async (dir) => {
  assert.deepEqual((await scan(dir)).findings, []);
}));

test('the Action and the command line say that the rules were skipped, and why', () => inRepo({ 'a.js': 'export const a = 1;\n', 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}' }, (dir) => {
  const why = /MCP rules skipped: no tracked file mentions MCP/;
  const env = { ...process.env, RINGOSEC_MODE: '', GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: join(dir, 'out'), INPUT_PATH: '.', 'INPUT_FAIL-ON': 'none', RINGOSEC_OSV_URL: 'http://127.0.0.1:9' };
  assert.match(execFileSync('node', [resolve('src/index.mjs')], { encoding: 'utf8', env, timeout: 60_000 }), why);
  assert.match(execFileSync('node', [resolve('src/cli.mjs'), 'scan', dir], { encoding: 'utf8', env, timeout: 60_000 }), why);
  const { code } = JSON.parse(execFileSync('node', [resolve('src/cli.mjs'), 'scan', dir, '--json'], { encoding: 'utf8', env, timeout: 60_000 }));
  assert.equal(code.mcpRules, false);
  assert.ok(JSON.parse(readFileSync('schema/scan-v1.json', 'utf8')).properties.code.oneOf[0].properties.mcpRules);
}));
