export const load = (req) => eval('(' + req.body.data + ')');
