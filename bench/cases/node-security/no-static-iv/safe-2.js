import crypto from 'node:crypto';
export const enc = (key) => crypto.createCipheriv('aes-256-cbc', key, crypto.randomBytes(16));
