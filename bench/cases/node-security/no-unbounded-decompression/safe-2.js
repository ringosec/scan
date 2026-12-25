import zlib from 'node:zlib';
export const zip = (data) => zlib.gzipSync(data);
