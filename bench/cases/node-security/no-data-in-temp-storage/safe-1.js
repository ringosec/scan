import fs from 'node:fs';
export const keep = (report) => fs.writeFileSync('./out/report.txt', report);
