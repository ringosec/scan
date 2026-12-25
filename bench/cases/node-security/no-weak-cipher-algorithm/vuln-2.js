import crypto from 'node:crypto';
export const enc = (key, iv) => crypto.createCipheriv('des-ede3-cbc', key, iv);
