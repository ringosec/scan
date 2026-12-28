import postgres from 'postgres';
const sql = postgres();
export const find = (req) => sql`SELECT * FROM users WHERE id = ${req.params.id}`;
