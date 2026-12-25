export const find = (client, username, cb) => client.search('ou=people,dc=example,dc=com', { filter: `(&(objectClass=person)(uid=${username}))` }, cb);
