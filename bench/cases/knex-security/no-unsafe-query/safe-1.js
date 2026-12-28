import knex from 'knex';
const db = knex({ client: 'pg' });
export const find = (req) => db.raw('SELECT * FROM users WHERE id = ?', [req.params.id]);
