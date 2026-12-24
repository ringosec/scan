import { execSync } from 'node:child_process';
export const head = () => execSync('git rev-parse HEAD');
