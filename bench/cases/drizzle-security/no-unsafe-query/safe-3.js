import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
const db = drizzle(process.env.DATABASE_URL);
export const now = () => db.execute(sql.raw('SELECT now()'));
