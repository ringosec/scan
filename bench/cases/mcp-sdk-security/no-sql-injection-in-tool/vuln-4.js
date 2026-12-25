import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Pool } from 'pg';
import { z } from 'zod';
const db = new Pool();
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
server.registerTool('user', { inputSchema: { id: z.string() } }, async ({ id }) => text(await db.query(`SELECT * FROM users WHERE id = ${id}`)));
