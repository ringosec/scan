import zlib from 'node:zlib';
export const unzip = (data) => zlib.gunzipSync(data, { maxOutputLength: 1024 * 1024 });
