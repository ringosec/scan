import vm from 'node:vm';
export const run = (code) => vm.runInNewContext(code, {});
