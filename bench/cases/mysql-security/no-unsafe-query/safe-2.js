import mysql from 'mysql2/promise';
const pool = mysql.createPool({ host: 'db' });
export const find = (req) => pool.execute('SELECT * FROM orders WHERE email = ?', [req.body.email]);
