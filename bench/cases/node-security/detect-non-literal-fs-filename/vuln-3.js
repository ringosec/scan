import fs from 'node:fs';
export function remove(userPath) { fs.unlinkSync(userPath); }
