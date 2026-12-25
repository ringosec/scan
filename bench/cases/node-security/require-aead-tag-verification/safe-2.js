import crypto from 'node:crypto';
export function dec(key, iv, data) {
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([d.update(data), d.final()]);
}
