import crypto from 'node:crypto';
export const enc = (req, key, iv) => crypto.createCipheriv(req.headers['x-cipher'], key, iv);
