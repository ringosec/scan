const TABLE = 'users';
export const find = (db, id) => db.query(`SELECT * FROM ${TABLE} WHERE id = ?`, [id]);
