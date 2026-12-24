export const part = (req, buf) => buf.slice(req.query.start, req.query.end);
