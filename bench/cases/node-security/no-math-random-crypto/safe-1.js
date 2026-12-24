import crypto from 'node:crypto';
export const token = () => crypto.randomBytes(32).toString('hex');
