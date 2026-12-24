import http from 'node:http';
export const get = (cb) => http.request({ host: 'example.com', insecureHTTPParser: true }, cb);
