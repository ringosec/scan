import xpath from 'xpath';
export const find = (doc, name) => xpath.parse('//user[name=$name]').select({ node: doc, variables: { name } });
