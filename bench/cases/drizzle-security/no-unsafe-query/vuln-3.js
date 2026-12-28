import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
const db = drizzle(process.env.DATABASE_URL);
export const find = (req) => db.select().from('users').where(sql.raw(`name = '${req.query.name}'`));
