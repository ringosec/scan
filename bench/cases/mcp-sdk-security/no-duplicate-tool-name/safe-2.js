import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
const other = new McpServer({ name: 'other', version: '1.0.0' });
server.registerTool('search', { inputSchema: {} }, async () => text('a'));
other.registerTool('search', { inputSchema: {} }, async () => text('b'));
