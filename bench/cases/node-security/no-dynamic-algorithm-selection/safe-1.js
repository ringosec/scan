import crypto from 'node:crypto';
export const digest = (data) => crypto.createHash('sha256').update(data).digest('hex');
