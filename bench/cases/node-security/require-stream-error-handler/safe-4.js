import { PassThrough } from 'node:stream';
export function send(res, body) {
  const out = new PassThrough();
  out.end(body);
  out.pipe(res);
}
