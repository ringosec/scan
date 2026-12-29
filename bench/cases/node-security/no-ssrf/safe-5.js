const HOSTS = ['api.example.com'];
export function load(req, res) {
  const target = new URL(req.query.u);
  if (!HOSTS.includes(target.hostname)) return res.sendStatus(400);
  return fetch(target.href);
}
