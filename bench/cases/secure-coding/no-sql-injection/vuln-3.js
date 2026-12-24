export function search(connection, req) {
  const sql = "SELECT * FROM items WHERE name LIKE '%" + req.query.q + "%'";
  return connection.execute(sql);
}
