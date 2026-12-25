export const all = (db) => db.query('SELECT * FROM users ' + 'ORDER BY id');
