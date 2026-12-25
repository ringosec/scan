import crypto from 'node:crypto';
export const hash = (password) => crypto.createHash('md5').update(password).digest('hex');
