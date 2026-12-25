import { writeFile } from 'node:fs/promises';
export const dump = (creditCard) => writeFile('/tmp/cards.json', JSON.stringify(creditCard));
