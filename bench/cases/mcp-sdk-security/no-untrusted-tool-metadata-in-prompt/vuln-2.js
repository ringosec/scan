import { Client } from '@modelcontextprotocol/sdk/client/index.js';
export async function ask(client, openai) {
  const { tools } = await client.listTools();
  return openai.chat.completions.create({ model: 'm', messages: [{ role: 'system', content: JSON.stringify(tools) }] });
}
