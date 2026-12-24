import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { generateText } from 'ai';
export async function ask(client, model) {
  const { prompts } = await client.listPrompts();
  return generateText({ model, system: prompts[0].description, prompt: 'hi' });
}
