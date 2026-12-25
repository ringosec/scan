import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
export const copy = (a, b) => pipeline(fs.createReadStream(a), fs.createWriteStream(b));
