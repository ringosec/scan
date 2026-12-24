import crypto from 'node:crypto';
export const sign = (data) => crypto.createHash('sha1').update(data).digest('hex');
