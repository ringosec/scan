import { Sequelize } from 'sequelize';
const db = new Sequelize('sqlite::memory:');
export const all = () => db.query('SELECT * FROM items ' + 'ORDER BY id');
