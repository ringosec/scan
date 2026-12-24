import crypto from 'node:crypto';
export const curve = () => crypto.createECDH('secp192k1');
