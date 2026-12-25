import xpath from 'xpath';
export const find = (doc, id) => xpath.select(`//order[@id='${id}']`, doc);
