import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const SERVERS = { files: { command: 'node', args: ['./files.js'] } };
export const connect = (name) => new StdioClientTransport(SERVERS[name]);
