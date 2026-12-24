export const auth = (req) => req.headers.authorization === process.env.API_TOKEN;
