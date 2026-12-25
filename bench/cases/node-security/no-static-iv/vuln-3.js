import crypto from 'node:crypto';
export const enc = (key) => crypto.createCipheriv('aes-256-gcm', key, Buffer.from('000102030405060708090a0b', 'hex'));
