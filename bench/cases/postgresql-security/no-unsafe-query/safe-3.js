import pg from 'pg';
const client = new pg.Client();
const TABLE = 'users';
export const find = (req) => client.query(`SELECT * FROM ${TABLE} WHERE id = $1`, [req.params.id]);
