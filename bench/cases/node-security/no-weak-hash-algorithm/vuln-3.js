import { createHash } from 'node:crypto';
export const legacy = (data) => createHash('MD4').update(data).digest('hex');
