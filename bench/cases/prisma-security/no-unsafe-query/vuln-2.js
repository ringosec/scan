import { PrismaClient } from '@prisma/client';
const db = new PrismaClient();
export const find = (req) => db.$queryRawUnsafe(`SELECT * FROM orders WHERE email = '${req.body.email}'`);
