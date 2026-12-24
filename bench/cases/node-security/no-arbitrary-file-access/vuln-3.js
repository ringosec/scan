import fs from 'node:fs';
import path from 'node:path';
export const stream = (req, res) => fs.createReadStream(path.join('/srv/files', req.params.name)).pipe(res);
