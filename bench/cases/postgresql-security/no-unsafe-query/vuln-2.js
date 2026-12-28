import pg from 'pg';
const client = new pg.Client();
export const find = (req) => client.query(`SELECT * FROM orders WHERE email = '${req.body.email}'`);
