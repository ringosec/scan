import crypto from 'node:crypto';
export const dh = () => crypto.createDiffieHellman(1024);
