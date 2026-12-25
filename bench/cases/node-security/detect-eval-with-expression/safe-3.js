export const pick = (handlers, name) => (Object.hasOwn(handlers, name) ? handlers[name]() : null);
