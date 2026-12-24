import { exec } from 'node:child_process';
export const ping = (req, res) => exec('ping -c 1 ' + req.query.host, (e, out) => res.send(out));
