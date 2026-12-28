import { PrismaClient } from '@prisma/client';
const db = new PrismaClient();
export const find = (req) => db.$queryRawUnsafe('SELECT * FROM orders WHERE email = $1', req.body.email);
