export const passwordReset = (user) => { const resetToken = Math.random().toString(36).slice(2); return sendResetEmail(user.email, resetToken); };
