import { execSync } from 'node:child_process';
export const archive = (dir) => execSync(`tar -czf out.tgz ${dir}`);
