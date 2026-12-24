export const filter = (req) => RegExp('^' + req.body.prefix + '.*', req.body.flags);
