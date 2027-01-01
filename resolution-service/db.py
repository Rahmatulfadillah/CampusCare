import os
import time
from datetime import datetime, timezone
from pymongo import MongoClient, ASCENDING
from pymongo.errors import DuplicateKeyError
import logger

MONGO_URI = os.getenv("MONGO_URI", "mongodb://resolution-db:27017")
MONGO_DB_NAME = os.getenv("MONGO_DB_NAME", "campuscare_resolution")

_client = None
_db = None


def get_db():
    global _client, _db
    if _db is not None:
        return _db
    _client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000)
    _db = _client[MONGO_DB_NAME]
    return _db


def _dt(iso_str):
    return datetime.fromisoformat(iso_str.replace("Z", "+00:00")).astimezone(timezone.utc)


SEED_HISTORIES = [
    # 1. AC ruang kelas rusak (Fasilitas, diproses)
    {
        "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        "studentId": "11111111-1111-4111-8111-111111111111",
        "eventType": "COMPLAINT_CREATED",
        "previousStatus": None,
        "newStatus": "diajukan",
        "note": "Pengaduan berhasil diajukan: AC ruang kelas rusak.",
        "actorId": "11111111-1111-4111-8111-111111111111",
        "actorName": "Budi Santoso",
        "actorRole": "mahasiswa",
        "eventId": "seed-event-c1-created",
        "correlationId": "seed-correlation-c1",
        "createdAt": _dt("2026-12-28T02:00:00Z"),
    },
    {
        "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        "studentId": "11111111-1111-4111-8111-111111111111",
        "eventType": "STATUS_CHANGED",
        "previousStatus": "diajukan",
        "newStatus": "diproses",
        "note": "Teknisi sarana prasarana sudah dijadwalkan untuk memeriksa unit AC di R.302.",
        "actorId": "33333333-3333-4333-8333-333333333333",
        "actorName": "Siti Rahma",
        "actorRole": "petugas",
        "eventId": "seed-event-c1-diproses",
        "correlationId": "seed-correlation-c1",
        "createdAt": _dt("2026-12-29T04:30:00Z"),
    },
    # 2. Koneksi Wi-Fi lambat (Infrastruktur, diproses)
    {
        "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        "studentId": "11111111-1111-4111-8111-111111111111",
        "eventType": "COMPLAINT_CREATED",
        "previousStatus": None,
        "newStatus": "diajukan",
        "note": "Pengaduan berhasil diajukan: Koneksi Wi-Fi lambat.",
        "actorId": "11111111-1111-4111-8111-111111111111",
        "actorName": "Budi Santoso",
        "actorRole": "mahasiswa",
        "eventId": "seed-event-c2-created",
        "correlationId": "seed-correlation-c2",
        "createdAt": _dt("2026-12-29T01:15:00Z"),
    },
    {
        "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        "studentId": "11111111-1111-4111-8111-111111111111",
        "eventType": "STATUS_CHANGED",
        "previousStatus": "diajukan",
        "newStatus": "diproses",
        "note": "Tim jaringan sedang mengecek beban access point di perpustakaan lantai 2.",
        "actorId": "33333333-3333-4333-8333-333333333333",
        "actorName": "Siti Rahma",
        "actorRole": "petugas",
        "eventId": "seed-event-c2-diproses",
        "correlationId": "seed-correlation-c2",
        "createdAt": _dt("2026-12-30T03:00:00Z"),
    },
    # 3. Kesalahan data akademik (Akademik, selesai)
    {
        "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
        "studentId": "11111111-1111-4111-8111-111111111111",
        "eventType": "COMPLAINT_CREATED",
        "previousStatus": None,
        "newStatus": "diajukan",
        "note": "Pengaduan berhasil diajukan: Kesalahan data akademik.",
        "actorId": "11111111-1111-4111-8111-111111111111",
        "actorName": "Budi Santoso",
        "actorRole": "mahasiswa",
        "eventId": "seed-event-c3-created",
        "correlationId": "seed-correlation-c3",
        "createdAt": _dt("2026-12-25T03:00:00Z"),
    },
    {
        "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
        "studentId": "11111111-1111-4111-8111-111111111111",
        "eventType": "STATUS_CHANGED",
        "previousStatus": "diajukan",
        "newStatus": "diproses",
        "note": "Bagian akademik sedang memverifikasi KRS dan sinkronisasi data SKS.",
        "actorId": "33333333-3333-4333-8333-333333333333",
        "actorName": "Siti Rahma",
        "actorRole": "petugas",
        "eventId": "seed-event-c3-diproses",
        "correlationId": "seed-correlation-c3",
        "createdAt": _dt("2026-12-26T02:00:00Z"),
    },
    {
        "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
        "studentId": "11111111-1111-4111-8111-111111111111",
        "eventType": "STATUS_CHANGED",
        "previousStatus": "diproses",
        "newStatus": "selesai",
        "note": "Data SKS Pemrograman Web sudah diperbarui. Silakan cek ulang kartu hasil studi.",
        "actorId": "33333333-3333-4333-8333-333333333333",
        "actorName": "Siti Rahma",
        "actorRole": "petugas",
        "eventId": "seed-event-c3-selesai",
        "correlationId": "seed-correlation-c3",
        "createdAt": _dt("2026-12-27T07:00:00Z"),
    },
]


def init_db(seed=False):
    db = get_db()
    for attempt in range(1, 11):
        try:
            db.command("ping")
            break
        except Exception as exc:
            logger.warn("db.connect.retry", status=attempt, error=exc)
            if attempt == 10:
                raise
            time.sleep(2)

    histories = db["complaint_histories"]
    histories.create_index([("complaintId", ASCENDING), ("createdAt", ASCENDING)], name="idx_complaint_created_at")
    histories.create_index(
        [("complaintId", ASCENDING), ("eventType", ASCENDING)],
        unique=True,
        partialFilterExpression={"eventType": "COMPLAINT_CREATED"},
        name="uniq_complaint_initial_event",
    )
    histories.create_index(
        [("requestId", ASCENDING)],
        unique=True,
        partialFilterExpression={"requestId": {"$type": "string"}},
        name="uniq_status_request_id",
    )

    processed = db["processed_events"]
    processed.create_index([("eventId", ASCENDING)], unique=True, name="uniq_processed_event_id")

    pending = db["pending_status_changes"]
    pending.create_index([("requestId", ASCENDING)], unique=True, name="uniq_pending_request_id")
    pending.create_index([("state", ASCENDING), ("updatedAt", ASCENDING)], name="idx_pending_state_updated")

    if seed:
        inserted_count = 0
        for item in SEED_HISTORIES:
            existing = histories.find_one({"eventId": item["eventId"]})
            if existing:
                continue
            try:
                histories.insert_one(dict(item))
                inserted_count += 1
            except DuplicateKeyError:
                pass
        logger.info("db.init", status="ok", meta={"seededHistories": inserted_count})
    else:
        logger.info("db.init", status="ok")
