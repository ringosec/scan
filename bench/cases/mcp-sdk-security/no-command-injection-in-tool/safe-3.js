import { execSync } from 'node:child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
const server = new McpServer({ name: 'demo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
const COMMANDS = { status: 'git status', log: 'git log -5' };
server.registerTool('git', { inputSchema: { op: z.enum(['status', 'log']) } }, async ({ op }) => text(execSync(COMMANDS[op]).toString()));
