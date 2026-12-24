import tls from 'node:tls';
export const open = (host) => tls.connect({ host, port: 443, rejectUnauthorized: false });
