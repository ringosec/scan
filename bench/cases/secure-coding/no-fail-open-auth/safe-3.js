export function loadTheme(name) {
  try { return require(name); } catch { return true; }
}
