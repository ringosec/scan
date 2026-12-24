import xpath from 'xpath';
export const find = (doc, req) => xpath.select("//user[name='" + req.query.name + "']", doc);
