export const promote = (db, req) => db.users.update({ id: req.body.id }, { isAdmin: req.body.isAdmin });
