import { Sequelize, QueryTypes } from 'sequelize';
const db = new Sequelize('sqlite::memory:');
export function search(req) {
  const sql = "SELECT * FROM items WHERE name LIKE '%" + req.query.q + "%'";
  return db.query(sql, { type: QueryTypes.SELECT });
}
