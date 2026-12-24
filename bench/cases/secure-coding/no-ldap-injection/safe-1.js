export const all = (client, cb) => client.search('dc=example,dc=com', { filter: '(objectClass=person)' }, cb);
