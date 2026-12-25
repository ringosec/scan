import crypto from 'node:crypto';
export const forgotPassword = (user) => {
  user.resetToken = crypto.randomBytes(32).toString('hex');
  user.resetTokenExpiresAt = Date.now() + 15 * 60 * 1000;
  return user.save();
};
