export const make = (req) => Buffer.alloc(Math.min(Number(req.query.size) || 0, 4096));
