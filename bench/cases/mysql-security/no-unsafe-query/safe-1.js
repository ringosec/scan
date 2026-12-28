import mysql from 'mysql';
const db = mysql.createConnection({ host: 'db' });
export const find = (req, done) => db.query('SELECT * FROM users WHERE id = ?', [req.params.id], done);
