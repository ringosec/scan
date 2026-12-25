import ejs from 'ejs';
export const page = (req) => ejs.render(req.body.template, {});
