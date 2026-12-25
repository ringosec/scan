export const find = (db, req) => db.query('SELECT * FROM users WHERE id = ' + req.params.id);
