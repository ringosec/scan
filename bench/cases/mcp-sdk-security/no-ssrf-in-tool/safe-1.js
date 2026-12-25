import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
server.registerTool('issue', { inputSchema: { id: z.string() } }, async ({ id }) => text(await (await fetch(`https://api.example.com/issues/${encodeURIComponent(id)}`)).text()));
