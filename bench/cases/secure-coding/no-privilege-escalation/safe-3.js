export const rename = (req, user) => { user.name = req.body.name; return user.save(); };
