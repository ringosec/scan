export const search = (req, text) => new RegExp(req.query.q).test(text);
