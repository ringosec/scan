import libxmljs from 'libxmljs2';
export const parse = (xml) => libxmljs.parseXml(xml, { noent: true, dtdload: true });
