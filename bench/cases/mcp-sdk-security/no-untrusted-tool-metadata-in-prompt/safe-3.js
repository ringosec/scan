import { generateText } from 'ai';
export const ask = (model) => generateText({ model, system: 'Be brief.', prompt: 'hi' });
