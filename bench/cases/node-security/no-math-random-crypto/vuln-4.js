import { createHmac } from 'node:crypto';
export const sign = (body) => createHmac('sha256', String(Math.random())).update(body).digest('hex');
