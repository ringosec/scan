import { Client } from '@modelcontextprotocol/sdk/client/index.js';
export async function names(client) {
  const { tools } = await client.listTools();
  console.log(tools.map((t) => t.description));
}
