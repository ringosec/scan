import fs from 'node:fs';
export function send(res) {
  const file = fs.createReadStream('./big.log');
  file.on('error', () => res.destroy());
  file.pipe(res);
}
