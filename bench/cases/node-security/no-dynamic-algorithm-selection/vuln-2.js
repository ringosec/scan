import crypto from 'node:crypto';
export const mac = (algorithm, key, data) => crypto.createHmac(algorithm, key).update(data).digest();
