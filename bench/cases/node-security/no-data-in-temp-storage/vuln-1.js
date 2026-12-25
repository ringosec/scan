import fs from 'node:fs';
export const keep = (password) => fs.writeFileSync('/tmp/password.txt', password);
