import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export const cache = (token) => fs.writeFileSync(path.join(os.tmpdir(), 'session-token'), token);
