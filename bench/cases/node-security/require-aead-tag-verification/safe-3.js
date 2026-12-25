import crypto from 'node:crypto';
export function enc(key, iv, data) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const out = Buffer.concat([c.update(data), c.final()]);
  return { out, tag: c.getAuthTag() };
}
