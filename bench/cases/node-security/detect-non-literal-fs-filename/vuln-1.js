import { readFileSync } from 'node:fs';
export const read = (req, res) => res.send(readFileSync(req.query.file, 'utf8'));
