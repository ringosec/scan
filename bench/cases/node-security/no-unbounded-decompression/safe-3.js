import zlib from 'node:zlib';
export const inflate = (data, cb) => zlib.inflate(data, { maxOutputLength: 1e6 }, cb);
