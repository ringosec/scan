import knex from 'knex';
const db = knex({ client: 'pg' });
export const find = (req) => db('users').whereRaw('name = ?', [req.query.name]);
