import { readFileSync } from 'node:fs';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const config = JSON.parse(readFileSync('.mcp.json', 'utf8'));
export const transport = new StdioClientTransport({ command: config.command, args: config.args });
