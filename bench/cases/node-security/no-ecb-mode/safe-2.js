import crypto from 'node:crypto';
export const enc = (key, iv) => crypto.createCipheriv('aes-128-cbc', key, iv);
