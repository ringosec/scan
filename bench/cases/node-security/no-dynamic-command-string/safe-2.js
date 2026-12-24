import { execFile } from 'node:child_process';
export const list = (dir) => execFile('ls', ['--', dir]);
