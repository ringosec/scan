import { execFile } from 'node:child_process';
export const clone = (url) => execFile('git', ['clone', '--', url]);
