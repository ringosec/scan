export const log = (logger, req) => logger.info({ username: req.body.username }, 'login attempt');
