import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
server.tool('find', { name: z.string() }, async ({ name }) => text(await pool.query("SELECT * FROM items WHERE name = '" + name + "'")));
