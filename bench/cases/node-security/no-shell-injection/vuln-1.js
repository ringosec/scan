import { exec } from 'node:child_process';
export const clone = (url) => exec('git clone ' + url);
