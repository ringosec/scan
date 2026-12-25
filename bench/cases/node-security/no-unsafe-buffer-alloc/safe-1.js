export const packet = (size) => Buffer.alloc(Math.min(size, 4096));
