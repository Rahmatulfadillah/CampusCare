const crypto = require('crypto');
const logger = require('../logger');

function correlationMiddleware(req, res, next) {
  const correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();
  req.correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);

  const startedAt = Date.now();
  res.on('finish', () => {
    if (req.path === '/api/health' || req.path === '/health') return;
    logger.info({
      correlationId,
      action: `${req.method} ${req.originalUrl}`,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
      meta: req.user ? { userId: req.user.id, role: req.user.role } : null,
    });
  });

  next();
}

module.exports = correlationMiddleware;
