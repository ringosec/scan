import http from 'node:http';
export const server = http.createServer((req, res) => res.end());
