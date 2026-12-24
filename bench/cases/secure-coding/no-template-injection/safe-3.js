import pug from 'pug';
export const page = (req, res) => res.send(pug.renderFile('./views/home.pug', { name: req.query.name }));
