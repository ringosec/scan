import { Sequelize } from 'sequelize';
const db = new Sequelize('sqlite::memory:');
export const find = (req) => db.query('SELECT * FROM users WHERE id = ?', { replacements: [req.params.id] });
