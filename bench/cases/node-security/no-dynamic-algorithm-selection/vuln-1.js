import crypto from 'node:crypto';
export const digest = (req) => crypto.createHash(req.query.algorithm).update(req.body).digest('hex');
