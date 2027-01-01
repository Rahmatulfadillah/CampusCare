module.exports = {
  PORT: Number(process.env.PORT || 8080),
  SERVICE_NAME: process.env.SERVICE_NAME || 'api-gateway',
  JWT_SECRET: process.env.JWT_SECRET,
  INTERNAL_API_KEY: process.env.INTERNAL_API_KEY,
  AUTH_SERVICE_URL: (process.env.AUTH_SERVICE_URL || 'http://auth-service:3001').replace(/\/$/, ''),
  COMPLAINT_SERVICE_URL: (process.env.COMPLAINT_SERVICE_URL || 'http://complaint-service:3002').replace(/\/$/, ''),
  RESOLUTION_SERVICE_URL: (process.env.RESOLUTION_SERVICE_URL || 'http://resolution-service:5000').replace(/\/$/, ''),
  REQUEST_TIMEOUT_MS: Number(process.env.REQUEST_TIMEOUT_MS || 3000),
  // Must exceed Resolution Service's worst-case downstream timeout + retries
  // (GET: 3 attempts * 3s + 0.6s backoff = 9.6s -> 12s buffer).
  RESOLUTION_REQUEST_TIMEOUT_MS: Number(process.env.RESOLUTION_REQUEST_TIMEOUT_MS || 12000),
  RETRY_MAX_ATTEMPTS: Number(process.env.RETRY_MAX_ATTEMPTS || 2),
  CB_FAILURE_THRESHOLD: Number(process.env.CB_FAILURE_THRESHOLD || 3),
  CB_COOLDOWN_MS: Number(process.env.CB_COOLDOWN_MS || 15000),
  CORS_ORIGIN: process.env.CORS_ORIGIN || '*',
};
