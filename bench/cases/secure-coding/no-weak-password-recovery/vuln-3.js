export const resetPassword = (req) => { console.log('password reset', req.body.token, req.body.password); return updatePassword(req.body); };
