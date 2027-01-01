import threading
import time
import requests
import logger


class ServiceUnavailableError(Exception):
    """Raised when downstream service is unreachable, times out, or circuit breaker is OPEN."""


class CircuitBreaker:
    def __init__(self, name, failure_threshold=3, cooldown_seconds=15):
        self.name = name
        self.failure_threshold = failure_threshold
        self.cooldown_seconds = cooldown_seconds
        self._lock = threading.Lock()
        self._state = "CLOSED"
        self._failure_count = 0
        self._opened_at = None

    @property
    def state(self):
        with self._lock:
            if (
                self._state == "OPEN"
                and self._opened_at is not None
                and (time.monotonic() - self._opened_at) >= self.cooldown_seconds
            ):
                self._state = "HALF_OPEN"
            return self._state

    def allow_request(self):
        with self._lock:
            if self._state == "OPEN":
                if (
                    self._opened_at is not None
                    and (time.monotonic() - self._opened_at) >= self.cooldown_seconds
                ):
                    self._state = "HALF_OPEN"
                    logger.info(
                        "circuit_breaker.half_open",
                        status="HALF_OPEN",
                        meta={"target": self.name},
                    )
                    return True
                return False
            return True

    def record_success(self, correlation_id=None):
        with self._lock:
            prev = self._state
            self._failure_count = 0
            self._state = "CLOSED"
            self._opened_at = None
            if prev != "CLOSED":
                logger.info(
                    "circuit_breaker.closed",
                    correlation_id=correlation_id,
                    status="CLOSED",
                    meta={"target": self.name},
                )

    def record_failure(self, correlation_id=None, error=None):
        with self._lock:
            self._failure_count += 1
            if self._state == "HALF_OPEN" or self._failure_count >= self.failure_threshold:
                self._state = "OPEN"
                self._opened_at = time.monotonic()
                logger.warn(
                    "circuit_breaker.open",
                    correlation_id=correlation_id,
                    status="OPEN",
                    error=error,
                    meta={"target": self.name, "failures": self._failure_count},
                )


def request_with_resilience(
    method,
    url,
    breaker,
    headers=None,
    json_body=None,
    timeout=3.0,
    max_retries=2,
    correlation_id=None,
):
    """
    Executes an HTTP call with timeout, circuit breaker, and exponential backoff retry.
    Retries are ONLY performed for safe/idempotent methods (GET, HEAD) on transient errors.
    """
    method_upper = method.upper()
    retryable = method_upper in ("GET", "HEAD")
    attempts = (max_retries + 1) if retryable else 1

    if not breaker.allow_request():
        logger.warn(
            "downstream.circuit_open",
            correlation_id=correlation_id,
            status=503,
            meta={"target": breaker.name, "method": method_upper, "url": url},
        )
        raise ServiceUnavailableError(
            f"Layanan {breaker.name} sedang tidak tersedia (circuit breaker aktif). Silakan coba lagi nanti."
        )

    last_error = None
    for attempt in range(1, attempts + 1):
        try:
            resp = requests.request(
                method=method_upper,
                url=url,
                headers=headers,
                json=json_body,
                timeout=timeout,
            )

            # Treat 502/503/504 as transient infrastructure failures
            if resp.status_code in (502, 503, 504):
                last_error = f"HTTP {resp.status_code}"
                if retryable and attempt < attempts:
                    backoff = 0.2 * (2 ** (attempt - 1))
                    logger.warn(
                        "downstream.retry",
                        correlation_id=correlation_id,
                        status=resp.status_code,
                        error=last_error,
                        meta={"target": breaker.name, "attempt": attempt, "backoffSec": backoff},
                    )
                    time.sleep(backoff)
                    continue
                breaker.record_failure(correlation_id=correlation_id, error=last_error)
                raise ServiceUnavailableError(
                    f"Layanan {breaker.name} sedang tidak tersedia. Silakan coba lagi nanti."
                )

            # Any other HTTP response (including 4xx like 404/409) means the service is alive
            breaker.record_success(correlation_id=correlation_id)
            return resp
        except ServiceUnavailableError:
            raise
        except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as exc:
            last_error = str(exc)
            if retryable and attempt < attempts:
                backoff = 0.2 * (2 ** (attempt - 1))
                logger.warn(
                    "downstream.retry",
                    correlation_id=correlation_id,
                    status="timeout_or_conn_error",
                    error=last_error,
                    meta={"target": breaker.name, "attempt": attempt, "backoffSec": backoff},
                )
                time.sleep(backoff)
                continue
            breaker.record_failure(correlation_id=correlation_id, error=last_error)
            raise ServiceUnavailableError(
                f"Layanan {breaker.name} sedang tidak tersedia. Silakan coba lagi nanti."
            ) from exc

    breaker.record_failure(correlation_id=correlation_id, error=last_error)
    raise ServiceUnavailableError(
        f"Layanan {breaker.name} sedang tidak tersedia. Silakan coba lagi nanti."
    )
