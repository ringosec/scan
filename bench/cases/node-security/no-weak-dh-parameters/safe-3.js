import crypto from 'node:crypto';
export const curve = () => crypto.createECDH('prime256v1');
