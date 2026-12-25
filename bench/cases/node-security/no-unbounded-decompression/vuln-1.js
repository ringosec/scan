import zlib from 'node:zlib';
export const unzip = (req) => zlib.gunzipSync(req.body);
