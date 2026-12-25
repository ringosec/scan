import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
server.registerTool('note', { inputSchema: { name: z.string(), body: z.string() } }, async ({ name, body }) => { writeFileSync(join('/srv/notes', name), body); return text('ok'); });
