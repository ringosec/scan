import xpath from 'xpath';
export const all = (doc) => xpath.select('//user/name', doc);
