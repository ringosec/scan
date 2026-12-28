import mysql from 'mysql2';
const db = mysql.createConnection({ host: 'db' });
export function search(req, done) {
  const sql = "SELECT * FROM items WHERE name LIKE '%" + req.query.q + "%'";
  db.query(sql, done);
}
