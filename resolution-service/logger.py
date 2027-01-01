import json
import os
import re
import sys
from datetime import datetime, timezone

SERVICE_NAME = os.getenv("SERVICE_NAME", "resolution-service")
SENSITIVE_KEY_RE = re.compile(r"password|token|authorization|secret|jwt|internal[-_]?key", re.IGNORECASE)


def _sanitize(value):
    if isinstance(value, dict):
        return {
            k: "[REDACTED]" if SENSITIVE_KEY_RE.search(str(k)) else _sanitize(v)
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [_sanitize(item) for item in value]
    return value


def log(level, action, correlation_id=None, status=None, error=None, duration_ms=None, meta=None):
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "level": level,
        "service": SERVICE_NAME,
        "correlationId": correlation_id,
        "action": action,
        "status": status,
        "error": str(error) if error is not None else None,
    }
    if duration_ms is not None:
        entry["durationMs"] = duration_ms
    if meta is not None:
        entry["meta"] = _sanitize(meta)

    line = json.dumps(entry, ensure_ascii=False)
    stream = sys.stderr if level == "error" else sys.stdout
    print(line, file=stream, flush=True)


def info(action, **kwargs):
    log("info", action, **kwargs)


def warn(action, **kwargs):
    log("warn", action, **kwargs)


def error(action, **kwargs):
    log("error", action, **kwargs)
