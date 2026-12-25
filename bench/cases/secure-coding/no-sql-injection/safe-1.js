export const find = (db, req) => db.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
