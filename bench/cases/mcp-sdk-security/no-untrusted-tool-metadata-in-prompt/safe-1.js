import { Client } from '@modelcontextprotocol/sdk/client/index.js';
export async function ask(client, llm) {
  const { tools } = await client.listTools();
  return llm.messages.create({ model: 'm', max_tokens: 100, system: 'Be brief.', tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })), messages: [] });
}
