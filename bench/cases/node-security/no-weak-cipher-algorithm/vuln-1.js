import crypto from 'node:crypto';
export const enc = (key, iv) => crypto.createCipheriv('des-cbc', key, iv);
