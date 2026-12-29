import escapeHtml from 'escape-html';
export function search(req, res) {
  const html = '<p>' + escapeHtml(req.query.q);
  res.send(html);
}
