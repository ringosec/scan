import fs from 'node:fs';
import zlib from 'node:zlib';
export const send = (res) => fs.createReadStream('./big.log').pipe(zlib.createGzip()).pipe(res);
