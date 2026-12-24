import { createDecipheriv } from 'node:crypto';
export const dec = (key) => createDecipheriv('AES-192-ECB', key, null);
