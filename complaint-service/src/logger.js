const SERVICE_NAME = process.env.SERVICE_NAME || 'complaint-service';
const SENSITIVE_KEY_REGEX = /password|token|authorization|secret|jwt|internal[-_]?key/i;

function sanitize(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(sanitize);
  if (typeof value === 'object') {
    const cleaned = {};
    for (const [k, v] of Object.entries(value)) {
      cleaned[k] = SENSITIVE_KEY_REGEX.test(k) ? '[REDACTED]' : sanitize(v);
    }
    return cleaned;
  }
  return value;
}

function log(level, { correlationId = null, action, status = null, error = null, durationMs = null, meta = null }) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    correlationId,
    action,
    status,
    error: error ? (typeof error === 'string' ? error : error.message || String(error)) : null,
  };
  if (durationMs !== null) entry.durationMs = durationMs;
  if (meta !== null) entry.meta = sanitize(meta);

  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
}

module.exports = {
  info: (payload) => log('info', payload),
  warn: (payload) => log('warn', payload),
  error: (payload) => log('error', payload),
};
