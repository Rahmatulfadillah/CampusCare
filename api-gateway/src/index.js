const express = require('express');
const cors = require('cors');
const config = require('./config');
const logger = require('./logger');
const correlationMiddleware = require('./middleware/correlation');
const { stripIdentityHeaders, authenticate, requireRole } = require('./middleware/auth');
const { CircuitBreaker, ServiceUnavailableError, callService } = require('./resilience');

if (!config.JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}

const app = express();
app.use(cors({ origin: config.CORS_ORIGIN, exposedHeaders: ['x-correlation-id'] }));
app.use(express.json());
app.use(correlationMiddleware);

// Independent circuit breaker per downstream service so one outage doesn't cascade.
const breakers = {
  auth: new CircuitBreaker('auth-service', {
    failureThreshold: config.CB_FAILURE_THRESHOLD,
    cooldownMs: config.CB_COOLDOWN_MS,
  }),
  complaint: new CircuitBreaker('complaint-service', {
    failureThreshold: config.CB_FAILURE_THRESHOLD,
    cooldownMs: config.CB_COOLDOWN_MS,
  }),
  resolution: new CircuitBreaker('resolution-service', {
    failureThreshold: config.CB_FAILURE_THRESHOLD,
    cooldownMs: config.CB_COOLDOWN_MS,
  }),
};

function buildForwardHeaders(req, includeAuth = false) {
  const headers = {
    'content-type': 'application/json',
    'x-correlation-id': req.correlationId,
  };
  if (includeAuth && req.headers.authorization) {
    headers.authorization = req.headers.authorization;
  }
  if (req.headers['x-request-id']) {
    headers['x-request-id'] = String(req.headers['x-request-id']);
  }
  if (req.headers['idempotency-key']) {
    headers['idempotency-key'] = String(req.headers['idempotency-key']);
  }
  if (req.user) {
    headers['x-user-id'] = req.user.id;
    headers['x-user-name'] = req.user.name;
    headers['x-user-role'] = req.user.role;
    headers['x-user-email'] = req.user.email || '';
  }
  return headers;
}

async function proxy(
  req,
  res,
  { targetName, breaker, url, method = req.method, body = req.body, includeAuth = false, timeoutMs = config.REQUEST_TIMEOUT_MS }
) {
  try {
    const result = await callService({
      targetName,
      breaker,
      url,
      method,
      headers: buildForwardHeaders(req, includeAuth),
      body,
      timeoutMs,
      maxRetries: config.RETRY_MAX_ATTEMPTS,
      correlationId: req.correlationId,
    });
    if (result.isJson) {
      return res.status(result.status).json(result.body);
    }
    return res.status(result.status).send(result.body);
  } catch (err) {
    if (err instanceof ServiceUnavailableError) {
      return res.status(503).json({
        error: 'SERVICE_UNAVAILABLE',
        message: err.message,
        service: targetName,
        correlationId: req.correlationId,
      });
    }
    logger.error({
      correlationId: req.correlationId,
      action: `gateway.proxy.${targetName}`,
      status: 500,
      error: err,
    });
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Terjadi kesalahan pada API Gateway.',
      correlationId: req.correlationId,
    });
  }
}

function queryString(req) {
  const idx = req.originalUrl.indexOf('?');
  return idx >= 0 ? req.originalUrl.slice(idx) : '';
}

// ========================
// Health endpoints
// ========================
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'api-gateway' });
});

app.get('/api/health', async (req, res) => {
  const check = async (name, url, breaker) => {
    try {
      const result = await callService({
        targetName: name,
        breaker,
        url,
        method: 'GET',
        headers: { 'x-correlation-id': req.correlationId },
        timeoutMs: 2000,
        maxRetries: 0,
        correlationId: req.correlationId,
      });
      return { status: result.status === 200 ? 'up' : 'degraded', circuit: breaker.getState() };
    } catch (_) {
      return { status: 'down', circuit: breaker.getState() };
    }
  };

  const [auth, complaint, resolution] = await Promise.all([
    check('auth-service', `${config.AUTH_SERVICE_URL}/health`, breakers.auth),
    check('complaint-service', `${config.COMPLAINT_SERVICE_URL}/health`, breakers.complaint),
    check('resolution-service', `${config.RESOLUTION_SERVICE_URL}/health`, breakers.resolution),
  ]);

  const allUp = auth.status === 'up' && complaint.status === 'up' && resolution.status === 'up';
  res.status(allUp ? 200 : 503).json({
    status: allUp ? 'ok' : 'degraded',
    service: 'api-gateway',
    services: {
      'auth-service': auth,
      'complaint-service': complaint,
      'resolution-service': resolution,
    },
    correlationId: req.correlationId,
  });
});

// ========================
// Auth routes
// ========================
app.post('/api/auth/login', (req, res) => {
  stripIdentityHeaders(req);
  return proxy(req, res, {
    targetName: 'auth-service',
    breaker: breakers.auth,
    url: `${config.AUTH_SERVICE_URL}/auth/login`,
    method: 'POST',
    body: req.body,
  });
});

app.get('/api/auth/me', authenticate, (req, res) => {
  return proxy(req, res, {
    targetName: 'auth-service',
    breaker: breakers.auth,
    url: `${config.AUTH_SERVICE_URL}/auth/me`,
    method: 'GET',
    includeAuth: true,
  });
});

// ========================
// Complaint routes
// ========================
app.get('/api/complaints/summary', authenticate, requireRole('mahasiswa', 'petugas'), (req, res) => {
  return proxy(req, res, {
    targetName: 'complaint-service',
    breaker: breakers.complaint,
    url: `${config.COMPLAINT_SERVICE_URL}/complaints/summary`,
    method: 'GET',
  });
});

app.get('/api/complaints', authenticate, requireRole('mahasiswa', 'petugas'), (req, res) => {
  return proxy(req, res, {
    targetName: 'complaint-service',
    breaker: breakers.complaint,
    url: `${config.COMPLAINT_SERVICE_URL}/complaints${queryString(req)}`,
    method: 'GET',
  });
});

app.post('/api/complaints', authenticate, requireRole('mahasiswa'), (req, res) => {
  return proxy(req, res, {
    targetName: 'complaint-service',
    breaker: breakers.complaint,
    url: `${config.COMPLAINT_SERVICE_URL}/complaints`,
    method: 'POST',
    body: req.body,
  });
});

app.get('/api/complaints/:id', authenticate, requireRole('mahasiswa', 'petugas'), (req, res) => {
  return proxy(req, res, {
    targetName: 'complaint-service',
    breaker: breakers.complaint,
    url: `${config.COMPLAINT_SERVICE_URL}/complaints/${encodeURIComponent(req.params.id)}`,
    method: 'GET',
  });
});

// ========================
// Resolution & History routes
// ========================
app.get('/api/complaints/:id/history', authenticate, requireRole('mahasiswa', 'petugas'), (req, res) => {
  return proxy(req, res, {
    targetName: 'resolution-service',
    breaker: breakers.resolution,
    url: `${config.RESOLUTION_SERVICE_URL}/complaints/${encodeURIComponent(req.params.id)}/history`,
    method: 'GET',
    timeoutMs: config.RESOLUTION_REQUEST_TIMEOUT_MS,
  });
});

app.post('/api/complaints/:id/responses', authenticate, requireRole('petugas'), (req, res) => {
  return proxy(req, res, {
    targetName: 'resolution-service',
    breaker: breakers.resolution,
    url: `${config.RESOLUTION_SERVICE_URL}/complaints/${encodeURIComponent(req.params.id)}/responses`,
    method: 'POST',
    body: req.body,
    timeoutMs: config.RESOLUTION_REQUEST_TIMEOUT_MS,
  });
});

// Status update goes to Resolution Service, which calls Complaint Service synchronously
// for strict status transition validation and saves history consistently.
app.patch('/api/complaints/:id/status', authenticate, requireRole('petugas'), (req, res) => {
  return proxy(req, res, {
    targetName: 'resolution-service',
    breaker: breakers.resolution,
    url: `${config.RESOLUTION_SERVICE_URL}/complaints/${encodeURIComponent(req.params.id)}/status`,
    method: 'PATCH',
    body: req.body,
    timeoutMs: config.RESOLUTION_REQUEST_TIMEOUT_MS,
  });
});

app.use((req, res) => {
  res.status(404).json({
    error: 'NOT_FOUND',
    message: 'Endpoint tidak ditemukan.',
    correlationId: req.correlationId,
  });
});

app.use((err, req, res, _next) => {
  logger.error({
    correlationId: req.correlationId,
    action: `${req.method} ${req.originalUrl}`,
    status: 500,
    error: err,
  });
  res.status(500).json({
    error: 'INTERNAL_ERROR',
    message: 'Terjadi kesalahan internal pada API Gateway.',
    correlationId: req.correlationId,
  });
});

const server = app.listen(config.PORT, () => {
  logger.info({ action: 'server.start', status: 'ok', meta: { port: config.PORT } });
});

const shutdown = () => {
  logger.info({ action: 'server.shutdown', status: 'stopping' });
  server.close(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
