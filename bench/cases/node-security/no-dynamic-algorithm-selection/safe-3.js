import crypto from 'node:crypto';
export const mac = (key, data) => crypto.createHmac('sha512', key).update(data).digest();
