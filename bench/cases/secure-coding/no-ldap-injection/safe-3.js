import ldapEscape from 'ldap-escape';
export const find = (client, username, cb) => client.search('dc=example,dc=com', { filter: ldapEscape.filter`(uid=${username})` }, cb);
