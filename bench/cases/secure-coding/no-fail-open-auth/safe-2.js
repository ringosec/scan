export async function authorize(req, res, next) {
  try { await checkPermission(req.user); } catch { return res.status(403).end(); }
  next();
}
