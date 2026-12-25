import crypto from 'node:crypto';
export const enc = (key) => crypto.createCipheriv('aes-256-cbc', key, '1234567890123456');
