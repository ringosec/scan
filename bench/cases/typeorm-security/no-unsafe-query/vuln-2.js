import { DataSource } from 'typeorm';
const db = new DataSource({ type: 'postgres' });
export const find = (req) => db.query(`SELECT * FROM orders WHERE email = '${req.body.email}'`);
