import crypto from 'node:crypto';
export const enc = (key) => crypto.createCipheriv('aes-128-ecb', key, null);
