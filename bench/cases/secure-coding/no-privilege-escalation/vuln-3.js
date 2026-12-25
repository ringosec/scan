export const run = (req) => process.setuid(req.query.uid);
