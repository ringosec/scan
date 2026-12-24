export async function authorize(req, res, next) {
  try { await checkPermission(req.user); } catch (e) { console.error(e); }
  next();
}
