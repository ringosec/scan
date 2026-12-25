export const find = (document, req) => document.evaluate(`//item[title="${req.body.title}"]`, document, null, 0, null);
