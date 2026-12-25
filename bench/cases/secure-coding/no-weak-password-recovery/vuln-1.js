export const forgotPassword = (user) => { user.resetToken = Date.now().toString(); return user.save(); };
