export function makePassword() {
  const password = String(Math.floor(Math.random() * 1e9));
  return password;
}
