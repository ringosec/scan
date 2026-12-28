import { Pool } from 'pg';
const db = new Pool();
export const find = (req) => db.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
