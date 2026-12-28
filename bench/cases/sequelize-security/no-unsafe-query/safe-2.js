import { Sequelize } from 'sequelize';
const db = new Sequelize('sqlite::memory:');
export const find = (req) => db.query('SELECT * FROM orders WHERE email = $1', { bind: [req.body.email] });
