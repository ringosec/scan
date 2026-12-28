import { DataSource } from 'typeorm';
const db = new DataSource({ type: 'postgres' });
export const all = () => db.query('SELECT * FROM items ' + 'ORDER BY id');
