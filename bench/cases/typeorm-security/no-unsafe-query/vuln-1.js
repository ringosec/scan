import { DataSource } from 'typeorm';
const db = new DataSource({ type: 'postgres' });
export const find = (req) => db.query('SELECT * FROM users WHERE id = ' + req.params.id);
