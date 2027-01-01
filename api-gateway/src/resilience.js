const logger = require('./logger');

class ServiceUnavailableError extends Error {
  constructor(serviceName, message) {
    super(message || `Layanan ${serviceName} sedang tidak tersedia. Silakan coba lagi nanti.`);
    this.name = 'ServiceUnavailableError';
    this.serviceName = serviceName;
    this.statusCode = 503;
  }
}

class CircuitBreaker {
  constructor(name, { failureThreshold = 3, cooldownMs = 15000 } = {}) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.openedAt = null;
  }

  getState() {
    if (this.state === 'OPEN' && Date.now() - this.openedAt >= this.cooldownMs) {
      this.state = 'HALF_OPEN';
    }
    return this.state;
  }

  allowRequest() {
    const current = this.getState();
    return current === 'CLOSED' || current === 'HALF_OPEN';
  }

  recordSuccess(correlationId) {
    const prev = this.state;
    this.failureCount = 0;
    this.state = 'CLOSED';
    this.openedAt = null;
    if (prev !== 'CLOSED') {
      logger.info({
        correlationId,
        action: 'circuit_breaker.closed',
        status: 'CLOSED',
        meta: { target: this.name },
      });
    }
  }

  recordFailure(correlationId, error) {
    this.failureCount += 1;
    if (this.state === 'HALF_OPEN' || this.failureCount >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
      logger.warn({
        correlationId,
        action: 'circuit_breaker.open',
        status: 'OPEN',
        error,
        meta: { target: this.name, failures: this.failureCount },
      });
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Performs an HTTP call to a downstream microservice with:
 * - Timeout (AbortController)
 * - Retry with exponential backoff (ONLY for safe/idempotent GET/HEAD methods)
 * - Circuit Breaker protection per downstream service
 */
async function callService({
  targetName,
  breaker,
  url,
  method = 'GET',
  headers = {},
  body = undefined,
  timeoutMs = 3000,
  maxRetries = 2,
  correlationId = null,
}) {
  const upperMethod = method.toUpperCase();
  const isRetryable = upperMethod === 'GET' || upperMethod === 'HEAD';
  const totalAttempts = isRetryable ? maxRetries + 1 : 1;

  if (!breaker.allowRequest()) {
    logger.warn({
      correlationId,
      action: 'gateway.circuit_open',
      status: 503,
      meta: { target: targetName, method: upperMethod, url },
    });
    throw new ServiceUnavailableError(
      targetName,
      `Layanan ${targetName} sedang tidak tersedia (circuit breaker aktif). Silakan coba beberapa saat lagi.`
    );
  }

  let lastError = null;
  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const fetchOptions = {
        method: upperMethod,
        headers,
        signal: controller.signal,
      };
      if (body !== undefined && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        fetchOptions.body = JSON.stringify(body);
      }

      const response = await fetch(url, fetchOptions);
      clearTimeout(timer);

      if (response.status === 502 || response.status === 503 || response.status === 504) {
        // Parse upstream body if it's a friendly 503 (e.g. Resolution reporting Complaint is down)
        // Only retry if GET/HEAD; otherwise forward the upstream 503 immediately without tripping CB
        // for the wrong service.
        const text = await response.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (_) {}

        if (isRetryable && attempt < totalAttempts) {
          const backoffMs = 200 * Math.pow(2, attempt - 1);
          logger.warn({
            correlationId,
            action: 'gateway.downstream.retry',
            status: response.status,
            error: `HTTP ${response.status}`,
            meta: { target: targetName, attempt, backoffMs },
          });
          await sleep(backoffMs);
          continue;
        }

        // If downstream returned a structured JSON error (e.g. resolution-service reporting
        // complaint-service unavailable), resolution-service itself IS alive — return it cleanly.
        if (json && json.error === 'SERVICE_UNAVAILABLE') {
          breaker.recordSuccess(correlationId);
          return { status: response.status, body: json, isJson: true };
        }

        breaker.recordFailure(correlationId, `HTTP ${response.status}`);
        throw new ServiceUnavailableError(
          targetName,
          json?.message || `Layanan ${targetName} sedang tidak tersedia. Silakan coba beberapa saat lagi.`
        );
      }

      // Any non-502/503/504 response (including 4xx like 401/403/404/409) confirms the service is healthy.
      breaker.recordSuccess(correlationId);
      const text = await response.text();
      try {
        return { status: response.status, body: JSON.parse(text), isJson: true };
      } catch (_) {
        return { status: response.status, body: text, isJson: false };
      }
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof ServiceUnavailableError) throw err;

      const reason = err.name === 'AbortError' ? `Timeout after ${timeoutMs}ms` : err.message;
      lastError = reason;

      if (isRetryable && attempt < totalAttempts) {
        const backoffMs = 200 * Math.pow(2, attempt - 1);
        logger.warn({
          correlationId,
          action: 'gateway.downstream.retry',
          status: 'network_error',
          error: reason,
          meta: { target: targetName, attempt, backoffMs },
        });
        await sleep(backoffMs);
        continue;
      }

      breaker.recordFailure(correlationId, reason);
      throw new ServiceUnavailableError(
        targetName,
        `Layanan ${targetName} sedang tidak tersedia. Silakan coba beberapa saat lagi.`
      );
    }
  }

  breaker.recordFailure(correlationId, lastError);
  throw new ServiceUnavailableError(
    targetName,
    `Layanan ${targetName} sedang tidak tersedia. Silakan coba beberapa saat lagi.`
  );
}

module.exports = { CircuitBreaker, ServiceUnavailableError, callService };
