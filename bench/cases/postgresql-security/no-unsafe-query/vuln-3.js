import postgres from 'postgres';
const sql = postgres();
export const find = (req) => sql.unsafe('SELECT * FROM users WHERE name = \'' + req.query.name + '\'');
