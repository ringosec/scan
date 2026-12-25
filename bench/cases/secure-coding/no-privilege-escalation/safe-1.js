export function update(req, user) {
  if (req.user.role !== 'admin') throw new Error('forbidden');
  user.role = req.body.role;
  return user.save();
}
