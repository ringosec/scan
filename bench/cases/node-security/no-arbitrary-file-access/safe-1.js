import fs from 'node:fs';
export const index = (req, res) => res.send(fs.readFileSync('./public/index.html'));
