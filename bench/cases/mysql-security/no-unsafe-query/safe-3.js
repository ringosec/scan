import mysql from 'mysql2';
const db = mysql.createConnection({ host: 'db' });
export const all = (done) => db.query('SELECT * FROM items ' + 'ORDER BY id', done);
