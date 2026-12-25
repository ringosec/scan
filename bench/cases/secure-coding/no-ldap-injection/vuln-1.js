export const find = (client, req, cb) => client.search('dc=example,dc=com', { filter: '(uid=' + req.query.user + ')' }, cb);
