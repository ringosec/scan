import libxmljs from 'libxmljs';
export const parse = (xml) => libxmljs.parseXmlString(xml, { noent: false, nonet: true });
