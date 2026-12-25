export const set = (req) => { process.env[req.body.key] = req.body.value; };
