import AdmZip from 'adm-zip';
export const names = (file) => new AdmZip(file).getEntries().length;
