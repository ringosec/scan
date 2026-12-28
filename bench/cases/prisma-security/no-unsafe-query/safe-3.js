import { PrismaClient } from '@prisma/client';
const db = new PrismaClient();
export const remove = (req) => db.$executeRaw`DELETE FROM users WHERE id = ${req.params.id}`;
