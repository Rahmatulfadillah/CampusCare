import os
import re
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

import requests
from flask import Flask, g, jsonify, request
from pymongo import ASCENDING
from pymongo.errors import DuplicateKeyError

import logger
from db import get_db, init_db
from resilience import CircuitBreaker, ServiceUnavailableError, request_with_resilience

app = Flask(__name__)

COMPLAINT_SERVICE_URL = os.getenv("COMPLAINT_SERVICE_URL", "http://complaint-service:3002").rstrip("/")
INTERNAL_API_KEY = os.getenv("INTERNAL_API_KEY", "")
RECONCILE_INTERVAL_SECONDS = float(os.getenv("RECONCILE_INTERVAL_SECONDS", "5"))
RECONCILE_MIN_AGE_SECONDS = float(os.getenv("RECONCILE_MIN_AGE_SECONDS", "3"))
VALID_STATUSES = ("diajukan", "diproses", "selesai")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)

# Single shared breaker across all threads (--workers 1 --threads 8)
complaint_breaker = CircuitBreaker("complaint-service", failure_threshold=3, cooldown_seconds=15)

# Initialize MongoDB indexes and seed histories on startup
init_db(seed=True)

_reconciler_started = False
_reconciler_lock = threading.Lock()


def _serialize_history(doc):
    created_at = doc.get("createdAt")
    if isinstance(created_at, datetime):
        created_at = created_at.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    return {
        "id": str(doc["_id"]),
        "complaintId": doc.get("complaintId"),
        "eventType": doc.get("eventType"),
        "previousStatus": doc.get("previousStatus"),
        "newStatus": doc.get("newStatus"),
        "note": doc.get("note", ""),
        "actorId": doc.get("actorId"),
        "actorName": doc.get("actorName"),
        "actorRole": doc.get("actorRole"),
        "requestId": doc.get("requestId"),
        "correlationId": doc.get("correlationId"),
        "createdAt": created_at,
    }


def _get_user():
    user_id = request.headers.get("x-user-id")
    user_name = request.headers.get("x-user-name") or "Pengguna"
    user_role = request.headers.get("x-user-role")
    if not user_id or not user_role:
        return None
    return {"id": user_id, "name": user_name, "role": user_role}


def _internal_headers(correlation_id):
    return {
        "x-internal-key": INTERNAL_API_KEY,
        "x-correlation-id": correlation_id,
        "content-type": "application/json",
    }


def _write_status_history_idempotent(
    *,
    complaint_id,
    student_id,
    previous_status,
    new_status,
    note,
    actor_id,
    actor_name,
    actor_role,
    request_id,
    correlation_id,
    created_at=None,
):
    """Writes STATUS_CHANGED history idempotently keyed by requestId."""
    db = get_db()
    histories = db["complaint_histories"]
    default_note = f"Status diubah dari {previous_status} menjadi {new_status}."
    doc = {
        "complaintId": complaint_id,
        "studentId": student_id,
        "eventType": "STATUS_CHANGED",
        "previousStatus": previous_status,
        "newStatus": new_status,
        "note": note if note else default_note,
        "actorId": actor_id,
        "actorName": actor_name,
        "actorRole": actor_role,
        "requestId": request_id,
        "eventId": None,
        "correlationId": correlation_id,
        "createdAt": created_at or datetime.now(timezone.utc),
    }
    try:
        result = histories.insert_one(doc)
        doc["_id"] = result.inserted_id
        return doc, True
    except DuplicateKeyError:
        existing = histories.find_one({"requestId": request_id})
        if existing:
            return existing, False
        raise


def reconcile_pending_once():
    """Reconciles PENDING status-change records against Complaint Service."""
    db = get_db()
    pending_col = db["pending_status_changes"]
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=RECONCILE_MIN_AGE_SECONDS)

    stale_records = list(
        pending_col.find({"state": "PENDING", "updatedAt": {"$lte": cutoff}})
        .sort("createdAt", ASCENDING)
        .limit(20)
    )
    if not stale_records:
        return

    for rec in stale_records:
        req_id = rec["requestId"]
        corr_id = rec.get("correlationId") or str(uuid.uuid4())
        try:
            resp = requests.get(
                f"{COMPLAINT_SERVICE_URL}/internal/complaints/status-requests/{req_id}",
                headers=_internal_headers(corr_id),
                timeout=3.0,
            )
            now = datetime.now(timezone.utc)

            if resp.status_code == 200:
                info = resp.json()
                _, created = _write_status_history_idempotent(
                    complaint_id=info["complaintId"],
                    student_id=info.get("studentId") or rec.get("studentId"),
                    previous_status=info["previousStatus"],
                    new_status=info["newStatus"],
                    note=rec.get("note", ""),
                    actor_id=rec["actorId"],
                    actor_name=rec["actorName"],
                    actor_role=rec["actorRole"],
                    request_id=req_id,
                    correlation_id=corr_id,
                )
                pending_col.update_one(
                    {"requestId": req_id},
                    {
                        "$set": {
                            "state": "COMPLETED",
                            "previousStatus": info["previousStatus"],
                            "newStatus": info["newStatus"],
                            "reconciled": True,
                            "lastError": None,
                            "updatedAt": now,
                        },
                        "$inc": {"attempts": 1},
                    },
                )
                logger.info(
                    "reconciler.status.completed",
                    correlation_id=corr_id,
                    status=200,
                    meta={
                        "requestId": req_id,
                        "complaintId": info["complaintId"],
                        "historyCreated": created,
                    },
                )
            elif resp.status_code == 404:
                pending_col.update_one(
                    {"requestId": req_id},
                    {
                        "$set": {
                            "state": "NOT_APPLIED",
                            "lastError": "Not committed in complaint-service",
                            "updatedAt": now,
                        },
                        "$inc": {"attempts": 1},
                    },
                )
                logger.info(
                    "reconciler.status.not_applied",
                    correlation_id=corr_id,
                    status=404,
                    meta={"requestId": req_id, "complaintId": rec["complaintId"]},
                )
            else:
                pending_col.update_one(
                    {"requestId": req_id},
                    {
                        "$set": {"lastError": f"HTTP {resp.status_code}", "updatedAt": now},
                        "$inc": {"attempts": 1},
                    },
                )
        except Exception as exc:
            pending_col.update_one(
                {"requestId": req_id},
                {
                    "$set": {"lastError": str(exc), "updatedAt": datetime.now(timezone.utc)},
                    "$inc": {"attempts": 1},
                },
            )
            logger.warn(
                "reconciler.status.retry",
                correlation_id=corr_id,
                status="retrying",
                error=exc,
                meta={"requestId": req_id},
            )


def _reconciler_loop():
    logger.info("reconciler.started", status="ok", meta={"intervalSeconds": RECONCILE_INTERVAL_SECONDS})
    while True:
        try:
            reconcile_pending_once()
        except Exception as exc:
            logger.error("reconciler.loop.error", status="retrying", error=exc)
        time.sleep(RECONCILE_INTERVAL_SECONDS)


def _start_reconciler_once():
    global _reconciler_started
    with _reconciler_lock:
        if _reconciler_started:
            return
        thread = threading.Thread(target=_reconciler_loop, name="status-reconciler", daemon=True)
        thread.start()
        _reconciler_started = True


_start_reconciler_once()


def _fetch_complaint_owner(complaint_id, correlation_id):
    """Find complaint ownerId from local Mongo history first; fallback to Complaint Service GET."""
    db = get_db()
    initial = db["complaint_histories"].find_one(
        {"complaintId": complaint_id, "studentId": {"$ne": None}},
        {"studentId": 1},
    )
    if initial and initial.get("studentId"):
        return initial["studentId"], None

    resp = request_with_resilience(
        "GET",
        f"{COMPLAINT_SERVICE_URL}/internal/complaints/{complaint_id}",
        breaker=complaint_breaker,
        headers=_internal_headers(correlation_id),
        timeout=3.0,
        max_retries=2,
        correlation_id=correlation_id,
    )
    if resp.status_code == 404:
        return None, (jsonify({"error": "NOT_FOUND", "message": "Pengaduan tidak ditemukan."}), 404)
    if resp.status_code != 200:
        return None, (
            jsonify({"error": "UPSTREAM_ERROR", "message": "Gagal memverifikasi kepemilikan pengaduan."}),
            resp.status_code,
        )
    data = resp.json().get("data") or {}
    return data.get("studentId"), None


@app.before_request
def attach_correlation():
    g.correlation_id = request.headers.get("x-correlation-id") or str(uuid.uuid4())
    g.started_at = time.monotonic()


@app.after_request
def finalize_response(response):
    response.headers["x-correlation-id"] = g.correlation_id
    if request.path != "/health":
        duration_ms = int((time.monotonic() - g.started_at) * 1000)
        logger.info(
            f"{request.method} {request.path}",
            correlation_id=g.correlation_id,
            status=response.status_code,
            duration_ms=duration_ms,
        )
    return response


@app.get("/health")
def health():
    try:
        db = get_db()
        db.command("ping")
        pending_count = db["pending_status_changes"].count_documents({"state": "PENDING"})
        return jsonify({
            "status": "ok",
            "service": "resolution-service",
            "complaintCircuit": complaint_breaker.state,
            "pendingStatusChanges": pending_count,
        }), 200
    except Exception as exc:
        logger.error("health", correlation_id=g.correlation_id, status=503, error=exc)
        return jsonify({"status": "error", "service": "resolution-service"}), 503


@app.get("/complaints/<complaint_id>/history")
def get_history(complaint_id):
    user = _get_user()
    if not user:
        return jsonify({"error": "UNAUTHORIZED", "message": "Identitas pengguna tidak ditemukan."}), 401
    if not UUID_RE.match(complaint_id):
        return jsonify({"error": "VALIDATION_ERROR", "message": "ID pengaduan tidak valid."}), 400

    try:
        if user["role"] == "mahasiswa":
            owner_id, err_resp = _fetch_complaint_owner(complaint_id, g.correlation_id)
            if err_resp:
                return err_resp
            if owner_id != user["id"]:
                logger.warn(
                    "resolution.history.forbidden",
                    correlation_id=g.correlation_id,
                    status=403,
                    meta={"complaintId": complaint_id, "requesterId": user["id"]},
                )
                return jsonify({"error": "FORBIDDEN", "message": "Anda tidak memiliki akses ke riwayat pengaduan ini."}), 403

        db = get_db()
        docs = list(
            db["complaint_histories"]
            .find({"complaintId": complaint_id})
            .sort("createdAt", ASCENDING)
        )
        return jsonify({"data": [_serialize_history(d) for d in docs]}), 200
    except ServiceUnavailableError as exc:
        return jsonify({
            "error": "SERVICE_UNAVAILABLE",
            "message": str(exc),
            "correlationId": g.correlation_id,
        }), 503
    except Exception as exc:
        logger.error("resolution.history.error", correlation_id=g.correlation_id, status=500, error=exc)
        return jsonify({"error": "INTERNAL_ERROR", "message": "Gagal memuat riwayat pengaduan."}), 500


@app.post("/complaints/<complaint_id>/responses")
def add_response(complaint_id):
    user = _get_user()
    if not user:
        return jsonify({"error": "UNAUTHORIZED", "message": "Identitas pengguna tidak ditemukan."}), 401
    if user["role"] != "petugas":
        return jsonify({"error": "FORBIDDEN", "message": "Hanya petugas yang dapat memberi tanggapan."}), 403
    if not UUID_RE.match(complaint_id):
        return jsonify({"error": "VALIDATION_ERROR", "message": "ID pengaduan tidak valid."}), 400

    body = request.get_json(silent=True) or {}
    note = (body.get("note") or body.get("message") or "").strip()
    if len(note) < 2:
        return jsonify({"error": "VALIDATION_ERROR", "message": "Tanggapan tidak boleh kosong."}), 400

    try:
        owner_id, err_resp = _fetch_complaint_owner(complaint_id, g.correlation_id)
        if err_resp:
            return err_resp

        db = get_db()
        doc = {
            "complaintId": complaint_id,
            "studentId": owner_id,
            "eventType": "RESPONSE_ADDED",
            "previousStatus": None,
            "newStatus": None,
            "note": note,
            # Actor identity strictly comes from verified JWT headers, never request body
            "actorId": user["id"],
            "actorName": user["name"],
            "actorRole": user["role"],
            "eventId": None,
            "correlationId": g.correlation_id,
            "createdAt": datetime.now(timezone.utc),
        }
        result = db["complaint_histories"].insert_one(doc)
        doc["_id"] = result.inserted_id

        logger.info(
            "resolution.response.added",
            correlation_id=g.correlation_id,
            status=201,
            meta={"complaintId": complaint_id, "actorId": user["id"]},
        )
        return jsonify({"data": _serialize_history(doc)}), 201
    except ServiceUnavailableError as exc:
        return jsonify({
            "error": "SERVICE_UNAVAILABLE",
            "message": str(exc),
            "correlationId": g.correlation_id,
        }), 503
    except Exception as exc:
        logger.error("resolution.response.error", correlation_id=g.correlation_id, status=500, error=exc)
        return jsonify({"error": "INTERNAL_ERROR", "message": "Gagal menyimpan tanggapan."}), 500


@app.patch("/complaints/<complaint_id>/status")
def update_status(complaint_id):
    user = _get_user()
    if not user:
        return jsonify({"error": "UNAUTHORIZED", "message": "Identitas pengguna tidak ditemukan."}), 401
    if user["role"] != "petugas":
        return jsonify({"error": "FORBIDDEN", "message": "Hanya petugas yang dapat memperbarui status pengaduan."}), 403
    if not UUID_RE.match(complaint_id):
        return jsonify({"error": "VALIDATION_ERROR", "message": "ID pengaduan tidak valid."}), 400

    body = request.get_json(silent=True) or {}
    new_status = str(body.get("status") or "").strip().lower()
    note = str(body.get("note") or "").strip()

    raw_request_id = (
        body.get("requestId")
        or request.headers.get("x-request-id")
        or request.headers.get("idempotency-key")
    )
    if raw_request_id:
        request_id = str(raw_request_id).strip()
        if not UUID_RE.match(request_id):
            return jsonify({"error": "VALIDATION_ERROR", "message": "requestId harus berupa UUID valid."}), 400
    else:
        request_id = str(uuid.uuid4())

    if new_status not in VALID_STATUSES:
        return jsonify({
            "error": "VALIDATION_ERROR",
            "message": f"Status harus salah satu dari: {', '.join(VALID_STATUSES)}.",
        }), 400

    db = get_db()
    pending_col = db["pending_status_changes"]
    now = datetime.now(timezone.utc)

    # Step 1: Record PENDING intent BEFORE calling Complaint Service (idempotent by requestId).
    existing_pending = pending_col.find_one({"requestId": request_id})
    if existing_pending:
        if existing_pending.get("complaintId") != complaint_id:
            return jsonify({
                "error": "REQUEST_ID_CONFLICT",
                "message": "requestId sudah digunakan untuk pengaduan lain.",
            }), 409
        if existing_pending.get("state") == "COMPLETED":
            existing_history = db["complaint_histories"].find_one({"requestId": request_id})
            return jsonify({
                "data": {
                    "id": complaint_id,
                    "status": existing_pending.get("newStatus"),
                },
                "history": _serialize_history(existing_history) if existing_history else None,
                "requestId": request_id,
                "idempotentReplay": True,
            }), 200
        # Reuse existing PENDING record so retry safely completes the same operation
        pending_col.update_one(
            {"requestId": request_id},
            {"$set": {"state": "PENDING", "updatedAt": now}},
        )
    else:
        pending_col.insert_one({
            "requestId": request_id,
            "complaintId": complaint_id,
            "studentId": None,
            "requestedStatus": new_status,
            "note": note,
            "actorId": user["id"],
            "actorName": user["name"],
            "actorRole": user["role"],
            "correlationId": g.correlation_id,
            "state": "PENDING",
            "attempts": 0,
            "lastError": None,
            "createdAt": now,
            "updatedAt": now,
        })

    # Step 2: Call Complaint Service synchronously with idempotent requestId.
    # No automatic retry here because PATCH mutates state (safe replay uses requestId).
    try:
        upstream_resp = request_with_resilience(
            "PATCH",
            f"{COMPLAINT_SERVICE_URL}/internal/complaints/{complaint_id}/status",
            breaker=complaint_breaker,
            headers=_internal_headers(g.correlation_id),
            json_body={"status": new_status, "requestId": request_id},
            timeout=3.0,
            max_retries=0,
            correlation_id=g.correlation_id,
        )
    except ServiceUnavailableError as exc:
        # Leave state=PENDING so background reconciler checks Complaint Service later
        # in case the request actually committed before the timeout/disconnect.
        pending_col.update_one(
            {"requestId": request_id},
            {"$set": {"lastError": str(exc), "updatedAt": datetime.now(timezone.utc)}},
        )
        logger.warn(
            "resolution.status.complaint_unavailable",
            correlation_id=g.correlation_id,
            status=503,
            error=exc,
            meta={"complaintId": complaint_id, "requestId": request_id},
        )
        return jsonify({
            "error": "SERVICE_UNAVAILABLE",
            "message": "Layanan pengaduan sedang tidak tersedia. Permintaan ditandai pending untuk rekonsiliasi otomatis.",
            "requestId": request_id,
            "correlationId": g.correlation_id,
        }), 503

    if upstream_resp.status_code != 200:
        try:
            payload = upstream_resp.json()
        except Exception:
            payload = {"error": "UPSTREAM_ERROR", "message": "Gagal memperbarui status di layanan pengaduan."}
        pending_col.update_one(
            {"requestId": request_id},
            {
                "$set": {
                    "state": "REJECTED",
                    "lastError": payload.get("message") or f"HTTP {upstream_resp.status_code}",
                    "updatedAt": datetime.now(timezone.utc),
                }
            },
        )
        return jsonify(payload), upstream_resp.status_code

    upstream_data = upstream_resp.json()
    complaint = upstream_data["data"]
    previous_status = upstream_data["previousStatus"]
    updated_status = upstream_data["newStatus"]
    updated_version = upstream_data.get("resultingVersion", complaint["version"])

    # Step 3: Write history idempotently by requestId, then mark PENDING -> COMPLETED.
    try:
        doc, _ = _write_status_history_idempotent(
            complaint_id=complaint_id,
            student_id=complaint.get("studentId"),
            previous_status=previous_status,
            new_status=updated_status,
            note=note,
            actor_id=user["id"],
            actor_name=user["name"],
            actor_role=user["role"],
            request_id=request_id,
            correlation_id=g.correlation_id,
        )
        pending_col.update_one(
            {"requestId": request_id},
            {
                "$set": {
                    "state": "COMPLETED",
                    "studentId": complaint.get("studentId"),
                    "previousStatus": previous_status,
                    "newStatus": updated_status,
                    "lastError": None,
                    "updatedAt": datetime.now(timezone.utc),
                }
            },
        )
    except Exception as exc:
        # Attempt compensating revert; if revert succeeds mark REVERTED.
        # If revert fails, keep state=PENDING so background reconciler finishes recording history.
        logger.error(
            "resolution.status.history_write_failed",
            correlation_id=g.correlation_id,
            status=500,
            error=exc,
            meta={"complaintId": complaint_id, "requestId": request_id, "revertingTo": previous_status},
        )
        reverted = False
        try:
            rev_resp = request_with_resilience(
                "POST",
                f"{COMPLAINT_SERVICE_URL}/internal/complaints/{complaint_id}/status/revert",
                breaker=complaint_breaker,
                headers=_internal_headers(g.correlation_id),
                json_body={
                    "previousStatus": previous_status,
                    "currentStatus": updated_status,
                    "expectedVersion": updated_version,
                    "requestId": request_id,
                },
                timeout=3.0,
                max_retries=0,
                correlation_id=g.correlation_id,
            )
            reverted = rev_resp.status_code == 200
        except Exception as revert_exc:
            logger.error(
                "resolution.status.revert_failed",
                correlation_id=g.correlation_id,
                status=500,
                error=revert_exc,
                meta={"complaintId": complaint_id, "requestId": request_id},
            )

        pending_col.update_one(
            {"requestId": request_id},
            {
                "$set": {
                    "state": "REVERTED" if reverted else "PENDING",
                    "studentId": complaint.get("studentId"),
                    "lastError": str(exc),
                    "updatedAt": datetime.now(timezone.utc),
                }
            },
        )
        msg = (
            "Gagal mencatat riwayat pengaduan. Perubahan status dibatalkan untuk menjaga konsistensi data."
            if reverted
            else "Gagal mencatat riwayat pengaduan. Sistem akan menyinkronkan riwayat otomatis melalui rekonsiliasi."
        )
        return jsonify({"error": "INTERNAL_ERROR", "message": msg, "requestId": request_id}), 500

    logger.info(
        "resolution.status.updated",
        correlation_id=g.correlation_id,
        status=200,
        meta={
            "complaintId": complaint_id,
            "requestId": request_id,
            "from": previous_status,
            "to": updated_status,
            "actorId": user["id"],
            "idempotentReplay": upstream_data.get("idempotentReplay", False),
        },
    )

    return jsonify({
        "data": complaint,
        "history": _serialize_history(doc),
        "requestId": request_id,
        "idempotentReplay": upstream_data.get("idempotentReplay", False),
    }), 200
