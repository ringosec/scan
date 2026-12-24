const DRIVERS = { pg: () => require('pg'), sqlite: () => require('better-sqlite3') };
export const driver = (name) => (Object.hasOwn(DRIVERS, name) ? DRIVERS[name]() : null);
