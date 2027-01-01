const jwt = require('jsonwebtoken');
const config = require('../config');
const logger = require('../logger');

function stripIdentityHeaders(req) {
  delete req.headers['x-user-id'];
  delete req.headers['x-user-name'];
  delete req.headers['x-user-role'];
  delete req.headers['x-user-email'];
  delete req.headers['x-internal-key'];
}

function authenticate(req, res, next) {
  stripIdentityHeaders(req);
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    logger.warn({
      correlationId: req.correlationId,
      action: 'gateway.auth.missing_token',
      status: 401,
      error: 'Missing Bearer token',
      meta: { path: req.originalUrl },
    });
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Silakan login terlebih dahulu (token tidak ditemukan).',
      correlationId: req.correlationId,
    });
  }

  const token = authHeader.slice(7).trim();
  try {
    const decoded = jwt.verify(token, config.JWT_SECRET);
    req.user = {
      id: decoded.sub,
      name: decoded.name,
      email: decoded.email,
      role: decoded.role,
      identityNumber: decoded.identityNumber || null,
    };
    return next();
  } catch (err) {
    logger.warn({
      correlationId: req.correlationId,
      action: 'gateway.auth.invalid_token',
      status: 401,
      error: err.message,
      meta: { path: req.originalUrl },
    });
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Token tidak valid atau sudah kedaluwarsa. Silakan login kembali.',
      correlationId: req.correlationId,
    });
  }
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      logger.warn({
        correlationId: req.correlationId,
        action: 'gateway.rbac.forbidden',
        status: 403,
        error: `Role ${req.user?.role || 'none'} denied`,
        meta: { path: req.originalUrl, allowedRoles },
      });
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Anda tidak memiliki hak akses untuk melakukan aksi ini.',
        correlationId: req.correlationId,
      });
    }
    return next();
  };
}

module.exports = { stripIdentityHeaders, authenticate, requireRole };
