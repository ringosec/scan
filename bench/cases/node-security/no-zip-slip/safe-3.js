import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
export function unpack(file, out) {
  for (const entry of new AdmZip(file).getEntries()) fs.writeFileSync(path.join(out, path.basename(entry.entryName)), entry.getData());
}
