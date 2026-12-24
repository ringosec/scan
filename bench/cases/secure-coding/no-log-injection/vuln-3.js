export const warn = (logger, req) => logger.warn('bad agent ' + req.headers['user-agent']);
