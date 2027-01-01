"""
CampusCare End-to-End & Negative Test Suite (runs exclusively through API Gateway).
Usage: python tests/e2e_test.py
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

GATEWAY = os.getenv("GATEWAY_URL", "http://localhost:8080/api").rstrip("/")

WIREFRAME_C1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
WIREFRAME_C2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"
WIREFRAME_C3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3"


def request(method, path, body=None, token=None, headers=None):
    hdrs = {"content-type": "application/json"}
    if token:
        hdrs["authorization"] = f"Bearer {token}"
    if headers:
        hdrs.update(headers)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(f"{GATEWAY}{path}", data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else None, dict(resp.headers)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8")
        try:
            payload = json.loads(raw) if raw else None
        except Exception:
            payload = {"raw": raw}
        return err.code, payload, dict(err.headers)


def assert_eq(label, actual, expected):
    if actual != expected:
        raise AssertionError(f"FAIL [{label}]: expected {expected!r}, got {actual!r}")
    print(f"PASS [{label}] -> {actual!r}")


def login(email, password):
    status, data, _ = request("POST", "/auth/login", {"email": email, "password": password})
    assert_eq(f"login {email}", status, 200)
    assert "token" in data and data["token"], "Missing JWT token"
    return data["token"], data["user"]


def wait_for_initial_history(complaint_id, token, timeout_sec=10):
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        status, data, _ = request("GET", f"/complaints/{complaint_id}/history", token=token)
        if status == 200 and data and len(data.get("data", [])) >= 1:
            return data["data"]
        time.sleep(0.5)
    raise AssertionError(f"Timed out waiting for async initial history for {complaint_id}")


def main():
    print(f"=== Running CampusCare E2E Tests via {GATEWAY} ===\n")

    # 1. Health check
    status, health, _ = request("GET", "/health")
    assert_eq("GET /api/health", status, 200)
    assert_eq("health overall status", health.get("status"), "ok")

    # 2. Negative: No token / invalid token / spoofed header
    status, _, _ = request("GET", "/complaints")
    assert_eq("no token GET /complaints", status, 401)
    status, _, _ = request("GET", "/complaints", token="not.a.valid.jwt")
    assert_eq("invalid token GET /complaints", status, 401)
    status, _, _ = request("GET", "/complaints", headers={"x-user-role": "petugas", "x-user-id": "fake"})
    assert_eq("spoofed header without JWT", status, 401)

    # 3. Login accounts
    budi_token, budi = login("budi@campus.ac.id", "mahasiswa123")
    ani_token, _ = login("ani@campus.ac.id", "mahasiswa123")
    petugas_token, petugas = login("petugas@campus.ac.id", "petugas123")

    # 4. Seed wireframe verification for Budi
    status, summary, _ = request("GET", "/complaints/summary", token=budi_token)
    assert_eq("seed summary status", status, 200)
    assert summary["total"] >= 3, f"Expected at least 3 seeded complaints, got {summary}"
    for cid in (WIREFRAME_C1, WIREFRAME_C2, WIREFRAME_C3):
        s, h, _ = request("GET", f"/complaints/{cid}/history", token=budi_token)
        assert_eq(f"seed history {cid[-1]}", s, 200)
        assert len(h["data"]) >= 2, f"Expected seeded history entries for {cid}"

    # 5. Negative: Ownership & RBAC
    status, _, _ = request("GET", f"/complaints/{WIREFRAME_C1}", token=ani_token)
    assert_eq("ani open budi complaint detail", status, 403)
    status, _, _ = request("GET", f"/complaints/{WIREFRAME_C1}/history", token=ani_token)
    assert_eq("ani open budi complaint history", status, 403)
    status, _, _ = request("PATCH", f"/complaints/{WIREFRAME_C1}/status", {"status": "selesai"}, token=budi_token)
    assert_eq("student update status", status, 403)
    status, _, _ = request("POST", f"/complaints/{WIREFRAME_C1}/responses", {"note": "test"}, token=budi_token)
    assert_eq("student add response", status, 403)
    status, _, _ = request(
        "POST",
        "/complaints",
        {"title": "Test", "category": "Fasilitas", "description": "Testing petugas create"},
        token=petugas_token,
    )
    assert_eq("officer create complaint", status, 403)

    # 6. Positive E2E: Create -> async history -> response -> diproses -> selesai
    corr_id = f"e2e-happy-{int(time.time())}"
    status, created, hdrs = request(
        "POST",
        "/complaints",
        {
            "title": "E2E Lampu Koridor Mati",
            "category": "Fasilitas",
            "description": "Lampu koridor gedung B lantai 2 mati sejak kemarin sore.",
        },
        token=budi_token,
        headers={"x-correlation-id": corr_id},
    )
    assert_eq("create complaint", status, 201)
    assert_eq("correlation header echoed", hdrs.get("x-correlation-id") or hdrs.get("X-Correlation-Id"), corr_id)
    new_id = created["data"]["id"]
    assert_eq("initial status diajukan", created["data"]["status"], "diajukan")

    # Wait for async RabbitMQ consumer to write initial history
    histories = wait_for_initial_history(new_id, budi_token, timeout_sec=10)
    assert_eq("async initial history eventType", histories[0]["eventType"], "COMPLAINT_CREATED")
    assert_eq("async initial history status", histories[0]["newStatus"], "diajukan")
    assert_eq("async initial history correlationId", histories[0]["correlationId"], corr_id)
    print(f"PASS [async consumer processed complaint.created] -> {new_id}")

    # 7. Negative: Skip status (diajukan -> selesai) must return 409
    status, conflict, _ = request(
        "PATCH",
        f"/complaints/{new_id}/status",
        {"status": "selesai", "note": "Coba lompat status"},
        token=petugas_token,
    )
    assert_eq("skip status diajukan->selesai", status, 409)
    assert_eq("skip conflict code", conflict["error"], "INVALID_STATUS_TRANSITION")

    # 8. Officer adds response (verify actorName from JWT, NOT spoofed body)
    status, resp_data, _ = request(
        "POST",
        f"/complaints/{new_id}/responses",
        {"note": "Laporan sudah diterima oleh tim teknis.", "actorName": "SPOOFED_NAME"},
        token=petugas_token,
    )
    assert_eq("officer add response", status, 201)
    assert_eq("actorName strictly from JWT", resp_data["data"]["actorName"], petugas["name"])

    # 9. Positive: diajukan -> diproses
    status, upd1, _ = request(
        "PATCH",
        f"/complaints/{new_id}/status",
        {"status": "diproses", "note": "Teknisi menuju lokasi.", "actorName": "SPOOFED_NAME"},
        token=petugas_token,
    )
    assert_eq("update diajukan->diproses", status, 200)
    assert_eq("updated status diproses", upd1["data"]["status"], "diproses")
    assert_eq("status actorName from JWT", upd1["history"]["actorName"], petugas["name"])

    # 10. Negative: Backward status (diproses -> diajukan) must return 409
    status, _, _ = request(
        "PATCH",
        f"/complaints/{new_id}/status",
        {"status": "diajukan"},
        token=petugas_token,
    )
    assert_eq("backward status diproses->diajukan", status, 409)

    # 11. Positive: diproses -> selesai
    status, upd2, _ = request(
        "PATCH",
        f"/complaints/{new_id}/status",
        {"status": "selesai", "note": "Lampu sudah diganti dan menyala normal."},
        token=petugas_token,
    )
    assert_eq("update diproses->selesai", status, 200)
    assert_eq("updated status selesai", upd2["data"]["status"], "selesai")

    # 12. Negative: Backward status (selesai -> diproses) must return 409
    status, _, _ = request(
        "PATCH",
        f"/complaints/{new_id}/status",
        {"status": "diproses"},
        token=petugas_token,
    )
    assert_eq("backward status selesai->diproses", status, 409)

    # 13. Verify full history timeline
    status, final_hist, _ = request("GET", f"/complaints/{new_id}/history", token=budi_token)
    assert_eq("fetch final history", status, 200)
    events = [h["eventType"] for h in final_hist["data"]]
    assert_eq(
        "history timeline sequence",
        events,
        ["COMPLAINT_CREATED", "RESPONSE_ADDED", "STATUS_CHANGED", "STATUS_CHANGED"],
    )

    # Cleanup note: print created ID for traceability
    print(f"\nALL E2E & NEGATIVE TESTS PASSED! (test complaintId={new_id}, correlationId={corr_id})")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"\nTEST FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
