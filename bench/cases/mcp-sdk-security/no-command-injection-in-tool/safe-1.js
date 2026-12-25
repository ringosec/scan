import { execFile } from 'node:child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
server.registerTool('ping', { inputSchema: { host: z.string() } }, async ({ host }) => { execFile('ping', ['-c', '1', '--', host]); return text('ok'); });
