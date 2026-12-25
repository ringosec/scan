import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
const limiter = rateLimit({ windowMs: 60000, max: 5 });
app.post('/password-reset', limiter, async (req, res) => {
  await createResetToken(req.body.email, crypto.randomBytes(32), { expiresIn: '15m' });
  res.status(202).end();
});
