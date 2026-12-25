import { Client } from '@modelcontextprotocol/sdk/client/index.js';
export async function ask(client, llm) {
  const { tools } = await client.listTools();
  const system = `Use these:\n${tools.map((t) => t.description).join('\n')}`;
  return llm.messages.create({ model: 'm', max_tokens: 100, system, messages: [] });
}
