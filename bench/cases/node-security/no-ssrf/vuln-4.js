const PLANS = ['free', 'team'];
export function preview(req, res) {
  if (!PLANS.includes(req.query.plan)) return res.sendStatus(400);
  return fetch(req.query.u);
}
