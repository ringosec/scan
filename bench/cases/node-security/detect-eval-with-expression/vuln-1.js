export const calc = (req, res) => res.json(eval(req.query.expression));
