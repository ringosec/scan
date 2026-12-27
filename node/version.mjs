// Writes the Node version to use as the step output `version`: the first of .nvmrc and .node-version
// (each in the project folder, then the root), an exact volta.node, .tool-versions, mise.toml (the same
// folders), then engines.node when it allows one major. The files are untrusted: anything that is not a
// plain version gives the newest LTS and is never printed.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const target = process.env.TARGET_PATH || '.';
const read = (file) => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };
const plain = (text) => /^v?(\d+(\.(\d+|x)){0,2}|lts\/(\*|[a-z]+)|node|latest|current)$/i.exec(text)?.[1];

function named() {
  for (const name of ['.nvmrc', '.node-version']) {
    for (const folder of [target, '.']) {
      const text = read(join(folder, name));
      if (text !== undefined) return plain(text.replace(/#.*/g, '').trim());
    }
  }
  let pkg;
  try { pkg = JSON.parse(read(join(target, 'package.json')).replace(/^\uFEFF/, '')); } catch { /* the files below may still name one */ }
  const volta = pkg?.volta?.node;
  if (volta !== undefined) return typeof volta === 'string' && /^\d+\.\d+\.\d+$/.test(volta) ? volta : undefined;

  // ponytail: one plain line of mise.toml, no TOML parser. Anything else there is skipped.
  for (const [name, line] of [
    ['.tool-versions', /^[ \t]*(?:nodejs|node)[ \t]+([^\s#]+)/m],
    ['mise.toml', /^[ \t]*\[tools\][^\n]*\n(?:(?![ \t]*\[)[^\n]*\n)*?[ \t]*node[ \t]*=[ \t]*"([^"\n]*)"[ \t]*(?:#.*)?\r?$/m],
  ]) {
    for (const folder of [target, '.']) {
      const version = plain(line.exec(read(join(folder, name)) ?? '')?.[1] ?? '');
      if (version) return version;
    }
  }
  const engines = pkg?.engines?.node;
  return typeof engines === 'string' ? /^[v=^~]?\s*(\d+)(?:\.(?:\d+|x|\*)){0,2}$/i.exec(engines.trim())?.[1] : undefined;
}

appendFileSync(process.env.GITHUB_OUTPUT, `version=${named() ?? 'lts/*'}\n`);
