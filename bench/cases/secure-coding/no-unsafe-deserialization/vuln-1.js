import serialize from 'node-serialize';
export const load = (req) => serialize.unserialize(req.cookies.profile);
