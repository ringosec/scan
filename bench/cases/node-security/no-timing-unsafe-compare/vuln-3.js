export function login(password, user) {
  if (password !== user.password) throw new Error('denied');
}
