export function verifyToken(token) {
  try { return decode(token).valid; } catch { return true; }
}
