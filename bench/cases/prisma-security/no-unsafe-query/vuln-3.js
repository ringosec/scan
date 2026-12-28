import { PrismaClient } from '@prisma/client';
const db = new PrismaClient();
export const remove = (req) => db.$executeRawUnsafe(`DELETE FROM users WHERE id = ${req.params.id}`);
