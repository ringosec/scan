import fs from 'node:fs';
import path from 'node:path';
import unzipper from 'unzipper';
export const unpack = (file) => fs.createReadStream(file).pipe(unzipper.Parse()).on('entry', (entry) => {
  entry.pipe(fs.createWriteStream(path.join('/srv/data', entry.path)));
});
