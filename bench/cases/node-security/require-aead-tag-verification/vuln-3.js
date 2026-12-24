import crypto from 'node:crypto';
export function dec(key, iv, data, tag) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return d.update(data);
}
