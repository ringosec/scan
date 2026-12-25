import { createHash } from 'node:crypto';
export const hash = (data) => createHash('sha3-256').update(data).digest('hex');
