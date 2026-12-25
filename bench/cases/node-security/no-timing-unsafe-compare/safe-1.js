import crypto from 'node:crypto';
export function verify(signature, expectedSignature) {
  const a = Buffer.from(signature), b = Buffer.from(expectedSignature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
