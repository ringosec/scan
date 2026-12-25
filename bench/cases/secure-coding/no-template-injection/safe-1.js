import ejs from 'ejs';
export const page = (req) => ejs.render('<h1><%= name %></h1>', { name: req.query.name });
