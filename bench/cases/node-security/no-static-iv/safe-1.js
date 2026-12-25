import crypto from 'node:crypto';
export function enc(key) {
  const iv = crypto.randomBytes(12);
  return { iv, cipher: crypto.createCipheriv('aes-256-gcm', key, iv) };
}
