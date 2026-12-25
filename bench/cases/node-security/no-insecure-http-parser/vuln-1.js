import http from 'node:http';
export const server = http.createServer({ insecureHTTPParser: true }, (req, res) => res.end());
