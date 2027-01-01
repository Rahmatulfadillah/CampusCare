import os
import re
import time
import uuid
from datetime import datetime, timezone

from flask import Flask, g, jsonify, request
from pymongo import ASCENDING

import logger
from db import get_db, init_db
from resilience import CircuitBreaker, ServiceUnavailableError, request_with_resilience

app = Flask(__name__)

COMPLAINT_SERVICE_URL = os.getenv("COMPLAINT_SERVICE_URL", "http://complaint-service:3002").rstrip("/")
INTERNAL_API_KEY = os.getenv("INTERNAL_API_KEY", "")
VALID_STATUSES = ("diajukan", "diproses", "selesai")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)

complaint_breaker = CircuitBreaker("complaint-service", failure_threshold=3, cooldown_seconds=15)

# Initialize MongoDB indexes and seed histories on startup
init_db(seed=True)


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
        get_db().command("ping")
        return jsonify({
            "status": "ok",
            "service": "resolution-service",
            "complaintCircuit": complaint_breaker.state,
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

    if new_status not in VALID_STATUSES:
        return jsonify({
            "error": "VALIDATION_ERROR",
            "message": f"Status harus salah satu dari: {', '.join(VALID_STATUSES)}.",
        }), 400

    # Step 1: Call Complaint Service synchronously to validate & persist the transition.
    # No automatic retry for PATCH because it mutates state.
    try:
        upstream_resp = request_with_resilience(
            "PATCH",
            f"{COMPLAINT_SERVICE_URL}/internal/complaints/{complaint_id}/status",
            breaker=complaint_breaker,
            headers=_internal_headers(g.correlation_id),
            json_body={"status": new_status},
            timeout=3.0,
            max_retries=0,
            correlation_id=g.correlation_id,
        )
    except ServiceUnavailableError as exc:
        logger.warn(
            "resolution.status.complaint_unavailable",
            correlation_id=g.correlation_id,
            status=503,
            error=exc,
            meta={"complaintId": complaint_id},
        )
        return jsonify({
            "error": "SERVICE_UNAVAILABLE",
            "message": "Layanan pengaduan sedang tidak tersedia. Status belum diubah, silakan coba lagi nanti.",
            "correlationId": g.correlation_id,
        }), 503

    if upstream_resp.status_code != 200:
        try:
            payload = upstream_resp.json()
        except Exception:
            payload = {"error": "UPSTREAM_ERROR", "message": "Gagal memperbarui status di layanan pengaduan."}
        return jsonify(payload), upstream_resp.status_code

    upstream_data = upstream_resp.json()
    complaint = upstream_data["data"]
    previous_status = upstream_data["previousStatus"]
    updated_status = upstream_data["newStatus"]
    updated_version = complaint["version"]

    # Step 2: Write history entry to MongoDB using actor identity from JWT headers.
    default_note = f"Status diubah dari {previous_status} menjadi {updated_status}."
    doc = {
        "complaintId": complaint_id,
        "studentId": complaint.get("studentId"),
        "eventType": "STATUS_CHANGED",
        "previousStatus": previous_status,
        "newStatus": updated_status,
        "note": note if note else default_note,
        "actorId": user["id"],
        "actorName": user["name"],
        "actorRole": user["role"],
        "eventId": None,
        "correlationId": g.correlation_id,
        "createdAt": datetime.now(timezone.utc),
    }

    try:
        result = get_db()["complaint_histories"].insert_one(doc)
        doc["_id"] = result.inserted_id
    except Exception as exc:
        # Compensating action: revert status in Complaint Service so status & history stay consistent!
        logger.error(
            "resolution.status.history_write_failed",
            correlation_id=g.correlation_id,
            status=500,
            error=exc,
            meta={"complaintId": complaint_id, "revertingTo": previous_status},
        )
        try:
            request_with_resilience(
                "POST",
                f"{COMPLAINT_SERVICE_URL}/internal/complaints/{complaint_id}/status/revert",
                breaker=complaint_breaker,
                headers=_internal_headers(g.correlation_id),
                json_body={
                    "previousStatus": previous_status,
                    "currentStatus": updated_status,
                    "expectedVersion": updated_version,
                },
                timeout=3.0,
                max_retries=0,
                correlation_id=g.correlation_id,
            )
        except Exception as revert_exc:
            logger.error(
                "resolution.status.revert_failed",
                correlation_id=g.correlation_id,
                status=500,
                error=revert_exc,
                meta={"complaintId": complaint_id},
            )
        return jsonify({
            "error": "INTERNAL_ERROR",
            "message": "Gagal mencatat riwayat pengaduan. Perubahan status dibatalkan untuk menjaga konsistensi data.",
        }), 500

    logger.info(
        "resolution.status.updated",
        correlation_id=g.correlation_id,
        status=200,
        meta={
            "complaintId": complaint_id,
            "from": previous_status,
            "to": updated_status,
            "actorId": user["id"],
        },
    )

    return jsonify({
        "data": complaint,
        "history": _serialize_history(doc),
    }), 200
