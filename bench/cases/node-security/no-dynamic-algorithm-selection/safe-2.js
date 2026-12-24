import crypto from 'node:crypto';
const ALGORITHM = 'aes-256-gcm';
export const enc = (key, iv) => crypto.createCipheriv(ALGORITHM, key, iv);
