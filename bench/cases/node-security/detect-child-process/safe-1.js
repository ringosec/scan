import { execFile } from 'node:child_process';
export const status = (cb) => execFile('git', ['status', '--short'], cb);
