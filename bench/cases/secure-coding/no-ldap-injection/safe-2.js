import ldap from 'ldapjs';
export const find = (client, username, cb) => client.search('dc=example,dc=com', { filter: new ldap.filters.EqualityFilter({ attribute: 'uid', value: username }) }, cb);
