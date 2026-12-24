import { readFile } from 'node:fs/promises';
const CONFIG = './config.json';
export const load = () => readFile(CONFIG, 'utf8');
