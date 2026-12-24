import { readFileSync } from 'node:fs';
export const version = () => readFileSync('./VERSION', 'utf8');
