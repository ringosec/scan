export const create = (db, req) => db.users.insert({ email: req.body.email, role: 'member' });
