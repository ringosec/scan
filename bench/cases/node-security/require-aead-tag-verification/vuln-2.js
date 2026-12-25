import crypto from 'node:crypto';
export function dec(key, iv, data) {
  const d = crypto.createDecipheriv('chacha20-poly1305', key, iv, { authTagLength: 16 });
  return d.update(data);
}
