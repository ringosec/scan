export const find = (pool, req) => pool.query(`SELECT * FROM orders WHERE email = '${req.body.email}'`);
