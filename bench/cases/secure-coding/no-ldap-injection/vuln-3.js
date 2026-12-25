import ldap from 'ldapjs';
export const login = (req, cb) => ldap.createClient({ url: 'ldaps://dir.example.com' }).search(`cn=users,dc=example,dc=com`, { filter: `(mail=${req.body.email})` }, cb);
