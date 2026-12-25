export const set = (req) => { process.env.LOG_LEVEL = req.body.level === 'debug' ? 'debug' : 'info'; };
