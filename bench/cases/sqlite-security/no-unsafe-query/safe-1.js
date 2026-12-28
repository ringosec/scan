import sqlite3 from 'sqlite3';
const db = new sqlite3.Database('app.db');
export const find = (req, done) => db.get('SELECT * FROM users WHERE id = ?', [req.params.id], done);
