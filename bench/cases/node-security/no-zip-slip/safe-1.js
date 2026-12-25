import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
export function unpack(file, out) {
  const root = path.resolve(out) + path.sep;
  for (const entry of new AdmZip(file).getEntries()) {
    const target = path.resolve(root, entry.entryName);
    if (!target.startsWith(root)) throw new Error('entry escapes the folder');
    fs.writeFileSync(target, entry.getData());
  }
}
