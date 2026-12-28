import knex from 'knex';
const db = knex({ client: 'mysql2' });
export const find = (req) => db.raw(`SELECT * FROM orders WHERE email = '${req.body.email}'`);
