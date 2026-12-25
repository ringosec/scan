import fs from 'node:fs';
export const copy = (a, b) => fs.createReadStream(a).on('error', console.error).pipe(fs.createWriteStream(b));
