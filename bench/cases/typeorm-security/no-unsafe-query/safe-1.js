import { DataSource } from 'typeorm';
const db = new DataSource({ type: 'postgres' });
export const find = (req) => db.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
