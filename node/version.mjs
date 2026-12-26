// Writes the Node version to use as the step output `version`: the first of .nvmrc and .node-version
// (each in the project folder, then the root), then an exact volta.node. The files are untrusted:
// anything that is not a plain version gives the newest LTS and is never printed.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const target = process.env.TARGET_PATH || '.';
const read = (file) => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };

function named() {
  for (const name of ['.nvmrc', '.node-version']) {
    for (const folder of [target, '.']) {
      const text = read(join(folder, name));
      if (text !== undefined) {
        const plain = text.replace(/#.*/g, '').trim();
        return /^v?(\d+(\.(\d+|x)){0,2}|lts\/(\*|[a-z]+)|node|latest|current)$/i.exec(plain)?.[1];
      }
    }
  }
  try {
    const { node } = JSON.parse(read(join(target, 'package.json'))).volta;
    return typeof node === 'string' && /^\d+\.\d+\.\d+$/.test(node) ? node : undefined;
  } catch { return undefined; }
}

appendFileSync(process.env.GITHUB_OUTPUT, `version=${named() ?? 'lts/*'}\n`);
