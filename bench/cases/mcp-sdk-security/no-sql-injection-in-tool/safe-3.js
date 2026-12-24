import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
const TABLES = { users: 'SELECT * FROM users', items: 'SELECT * FROM items' };
server.registerTool('list', { inputSchema: { table: z.enum(['users', 'items']) } }, async ({ table }) => text(await db.query(TABLES[table])));
