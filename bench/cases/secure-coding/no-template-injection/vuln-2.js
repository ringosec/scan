import pug from 'pug';
export const page = (req, res) => res.send(pug.compile('h1 Hello ' + req.query.name)());
