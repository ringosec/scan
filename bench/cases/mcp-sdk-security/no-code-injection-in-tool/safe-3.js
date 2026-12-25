import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
const OPS = { add: (a, b) => a + b };
server.registerTool('op', { inputSchema: { op: z.enum(['add']), a: z.number(), b: z.number() } }, async ({ op, a, b }) => text(String(OPS[op](a, b))));
