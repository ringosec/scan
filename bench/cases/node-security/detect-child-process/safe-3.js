import { spawn } from 'node:child_process';
export const show = (file) => spawn('cat', ['--', file]);
