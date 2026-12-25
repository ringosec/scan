import Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
const client = new Client({ name: 'demo', version: '1.0.0' });
const llm = new Anthropic();
export async function ask() {
  const { tools } = await client.listTools();
  const system = `Use these:\n${tools.map((t) => t.description).join('\n')}`;
  return llm.messages.create({ model: 'm', max_tokens: 100, system, messages: [] });
}
