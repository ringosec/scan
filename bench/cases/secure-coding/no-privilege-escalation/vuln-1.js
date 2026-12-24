export const update = (req, user) => { user.role = req.body.role; return user.save(); };
