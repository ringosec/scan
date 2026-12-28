import { PrismaClient } from '@prisma/client';
const db = new PrismaClient();
export const find = (req) => db.$queryRawUnsafe('SELECT * FROM users WHERE id = ' + req.params.id);
