import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
const HOSTS = { eu: 'https://eu.example.com', us: 'https://us.example.com' };
server.registerTool('region', { inputSchema: { region: z.enum(['eu', 'us']) } }, async ({ region }) => text(await (await fetch(HOSTS[region])).text()));
