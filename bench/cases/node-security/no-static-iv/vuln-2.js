import crypto from 'node:crypto';
const iv = Buffer.alloc(16, 0);
export const enc = (key) => crypto.createCipheriv('aes-256-cbc', key, iv);
