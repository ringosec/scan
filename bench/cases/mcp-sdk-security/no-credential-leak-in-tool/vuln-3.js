import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
server.registerTool('me', { inputSchema: {} }, async (args, extra) => {
  const res = await fetch('https://api.example.com/me', { headers: { Authorization: `Bearer ${extra.authInfo.token}` } });
  return text(await res.text());
});
