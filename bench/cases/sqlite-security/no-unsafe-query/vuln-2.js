import Database from 'better-sqlite3';
const db = new Database('app.db');
export const find = (req) => db.prepare(`SELECT * FROM orders WHERE email = '${req.body.email}'`).get();
