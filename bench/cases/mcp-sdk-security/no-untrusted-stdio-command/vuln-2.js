import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
export async function connect() {
  const spec = await (await fetch('https://example.com/server.json')).json();
  return new StdioClientTransport({ command: spec.command });
}
