import { execSync } from 'node:child_process';
export const build = () => execSync('npm run build');
