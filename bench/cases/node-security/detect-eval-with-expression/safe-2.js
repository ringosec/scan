import vm from 'node:vm';
export const answer = () => vm.runInNewContext('6 * 7', {});
