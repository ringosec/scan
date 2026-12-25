import fs from 'node:fs';
export const del = (req, res) => fs.unlink(req.body.filename, () => res.end());
