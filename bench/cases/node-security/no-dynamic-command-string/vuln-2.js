import { execFile } from 'node:child_process';
export const run = (dir) => execFile('bash', ['-c', 'ls ' + dir]);
