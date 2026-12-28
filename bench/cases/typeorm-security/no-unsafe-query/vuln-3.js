import { DataSource } from 'typeorm';
const db = new DataSource({ type: 'postgres' });
export const find = (req) => db.createQueryBuilder().select('u').from('users', 'u').where(`u.name = '${req.query.name}'`).getMany();
