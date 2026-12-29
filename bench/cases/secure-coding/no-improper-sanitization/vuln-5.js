export function search(req, res) {
  const html = '<p>' + req.query.q;
  res.send(html);
}
