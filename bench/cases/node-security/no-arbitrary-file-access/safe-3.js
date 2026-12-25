import fs from 'node:fs';
import path from 'node:path';
export function get(req, res) {
  const root = path.resolve('/srv/files') + path.sep;
  const target = path.resolve(root, req.query.path);
  if (!target.startsWith(root)) return res.status(400).end();
  return res.send(fs.readFileSync(target));
}
