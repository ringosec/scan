import { brotliDecompressSync } from 'node:zlib';
export const read = (data) => brotliDecompressSync(data);
