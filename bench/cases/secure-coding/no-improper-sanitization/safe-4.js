import escapeHtml from 'escape-html';
export const hello = (req, res) => res.send(`<h1>${escapeHtml(req.query.n)}</h1>`);
