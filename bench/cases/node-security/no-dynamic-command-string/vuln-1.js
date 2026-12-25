import { spawn } from 'node:child_process';
export const run = (name) => spawn('sh', ['-c', `echo ${name}`]);
