import { writeFile } from 'node:fs/promises';
export const save = (name, data) => writeFile('./uploads/' + name, data);
