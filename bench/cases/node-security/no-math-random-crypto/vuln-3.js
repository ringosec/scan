import crypto from 'node:crypto';
export const sessionId = () => crypto.pseudoRandomBytes(16).toString('hex');
