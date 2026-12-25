import zlib from 'node:zlib';
export const inflate = (data, cb) => zlib.inflate(data, cb);
