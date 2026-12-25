import https from 'node:https';
const options = { insecureHTTPParser: true };
export const get = (cb) => https.get('https://example.com', options, cb);
