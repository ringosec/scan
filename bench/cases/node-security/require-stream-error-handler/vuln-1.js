import fs from 'node:fs';
export const copy = (a, b) => fs.createReadStream(a).pipe(fs.createWriteStream(b));
