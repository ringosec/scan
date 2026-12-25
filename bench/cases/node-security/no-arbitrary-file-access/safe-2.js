import fs from 'node:fs';
import path from 'node:path';
export const stream = (req, res) => fs.createReadStream(path.join('/srv/files', path.basename(req.params.name))).pipe(res);
