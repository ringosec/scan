import crypto from 'node:crypto';
export const dec = (key, payload) => crypto.createDecipheriv('aes-256-cbc', key, payload.subarray(0, 16));
