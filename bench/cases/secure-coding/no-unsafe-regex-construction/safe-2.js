const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const search = (req, text) => new RegExp(escape(req.query.q)).test(text);
