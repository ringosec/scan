import crypto from 'node:crypto';
export const enc = (key) => crypto.createCipheriv('rc4', key, null);
