import fs from 'node:fs';
export const get = (req, res) => res.send(fs.readFileSync(req.query.path));
