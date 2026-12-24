import tls from 'node:tls';
export const open = (host, ca) => tls.connect({ host, port: 443, ca });
