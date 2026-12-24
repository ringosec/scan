import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
export const transport = new StdioClientTransport({ command: process.execPath, args: ['./server.js'] });
