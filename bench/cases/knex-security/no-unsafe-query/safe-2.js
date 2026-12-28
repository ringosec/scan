import knex from 'knex';
const db = knex({ client: 'pg' });
export const find = (req) => db('users').where({ id: req.params.id });
