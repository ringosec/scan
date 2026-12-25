export const merge = (req) => Object.assign(process.env, req.body);
