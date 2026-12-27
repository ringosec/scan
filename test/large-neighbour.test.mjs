// The MCP rules read the files next to the one they check. A huge generated file there used to use up all memory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SERVER = `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { exec } from 'node:child_process';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
server.registerTool('run', { description: 'Run it', inputSchema: { cmd: z.string() } }, async ({ cmd }) => {
  exec(cmd);
  return { content: [] };
});
`;

test('a 17 MB generated file next to an MCP server does not run the scan out of memory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ringosec-large-'));
  try {
    writeFileSync(join(dir, 'server.js'), SERVER);
    writeFileSync(join(dir, 'bundle.js'), `import '@modelcontextprotocol/sdk';\n${'f(1,2);\n'.repeat(17e6 / 8)}`);
    const code = `const { scan } = await import(${JSON.stringify(new URL('../src/engine.mjs', import.meta.url).href)});
console.log(JSON.stringify((await scan(${JSON.stringify(dir)}, ['server.js'])).byRule));`;
    const r = spawnSync(process.execPath, ['--max-old-space-size=512', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr.slice(-600));
    assert.ok(JSON.parse(r.stdout)['mcp-sdk-security/no-command-injection-in-tool'], r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
