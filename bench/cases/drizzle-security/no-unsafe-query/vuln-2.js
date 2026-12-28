import { drizzle } from 'drizzle-orm/mysql2';
import { sql } from 'drizzle-orm';
const db = drizzle(process.env.DATABASE_URL);
export const find = (req) => db.execute(sql.raw(`SELECT * FROM orders WHERE email = '${req.body.email}'`));
