import crypto from 'node:crypto';
export const dh = () => crypto.getDiffieHellman('modp15');
