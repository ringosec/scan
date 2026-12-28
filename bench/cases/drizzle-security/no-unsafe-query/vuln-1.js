import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
const db = drizzle(process.env.DATABASE_URL);
export const find = (req) => db.execute(sql.raw('SELECT * FROM users WHERE id = ' + req.params.id));
