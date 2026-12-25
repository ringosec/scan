import crypto from 'node:crypto';
export const enc = (key, iv) => crypto.createCipheriv('chacha20-poly1305', key, iv, { authTagLength: 16 });
