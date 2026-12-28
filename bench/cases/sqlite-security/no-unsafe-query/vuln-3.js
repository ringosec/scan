import Database from 'better-sqlite3';
const db = new Database('app.db');
export const remove = (req) => db.exec('DELETE FROM users WHERE id = ' + req.params.id);
