import { spawn } from 'node:child_process';
export const run = (req) => spawn(req.body.program, ['--version']);
