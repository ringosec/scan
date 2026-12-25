import crypto from 'node:crypto';
export const dh = () => crypto.createDiffieHellman(3072);
