import crypto from 'node:crypto';
export const enc = (key, iv) => crypto.createCipheriv('aes-256-gcm', key, iv);
