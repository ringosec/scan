import libxmljs from 'libxmljs';
export const parse = (req) => libxmljs.parseXmlString(req.body, { noent: true });
