const ALLOWED = ['LOG_LEVEL', 'TZ'];
export function load(defaults) {
  for (const key of ALLOWED) process.env[key] = defaults[key];
}
