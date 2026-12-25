import { exec } from 'node:child_process';
export const convert = (input) => exec(`convert ${input} out.png`);
