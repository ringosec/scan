import AdmZip from 'adm-zip';
export const unpack = (req) => new AdmZip(req.file.path).extractAllTo('/var/www/public', true);
