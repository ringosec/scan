import http from 'node:http';
export const server = http.createServer({ insecureHTTPParser: false }, (req, res) => res.end());
