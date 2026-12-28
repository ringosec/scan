import Database from 'better-sqlite3';
const db = new Database('app.db');
export const all = () => db.prepare('SELECT * FROM users ' + 'ORDER BY id').all();
