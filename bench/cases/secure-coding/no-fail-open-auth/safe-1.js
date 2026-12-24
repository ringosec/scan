import jwt from 'jsonwebtoken';
export function isAuthenticated(token, secret) {
  try { jwt.verify(token, secret); return true; } catch { return false; }
}
