export const fail = (res, user) => res.status(500).json({ error: 'failed', apiKey: user.apiKey });
