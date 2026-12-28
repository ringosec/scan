import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { users } from './schema.js';
const db = drizzle(process.env.DATABASE_URL);
export const find = (req) => db.select().from(users).where(eq(users.id, req.params.id));
