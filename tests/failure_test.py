"""
CampusCare Failure Simulation Tests (requires Docker Compose access from host).
1. Stop resolution-service & resolution-consumer -> create complaint -> verify saved ->
   start them back -> verify event complaint.created is processed into MongoDB history.
2. Stop complaint-service -> attempt status update via Gateway -> verify HTTP 503 &
   circuit breaker opens (fast failure) -> start complaint-service back -> verify recovery.

Usage: python tests/failure_test.py
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

GATEWAY = os.getenv("GATEWAY_URL", "http://localhost:8080/api").rstrip("/")
WIREFRAME_C1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"


def run_cmd(args):
    print(f"$ {' '.join(args)}")
    res = subprocess.run(args, capture_output=True, text=True, check=True)
    if res.stdout.strip():
        print(res.stdout.strip())
    return res


def request(method, path, body=None, token=None, headers=None):
    hdrs = {"content-type": "application/json"}
    if token:
        hdrs["authorization"] = f"Bearer {token}"
    if headers:
        hdrs.update(headers)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(f"{GATEWAY}{path}", data=data, headers=hdrs, method=method)
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else None, int((time.monotonic() - t0) * 1000)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8")
        try:
            payload = json.loads(raw) if raw else None
        except Exception:
            payload = {"raw": raw}
        return err.code, payload, int((time.monotonic() - t0) * 1000)


def login(email, password):
    status, data, _ = request("POST", "/auth/login", {"email": email, "password": password})
    assert status == 200, f"Login failed: {status} {data}"
    return data["token"]


def wait_healthy(service_key, timeout_sec=35):
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        status, data, _ = request("GET", "/health")
        if data and data.get("services", {}).get(service_key, {}).get("status") == "up":
            return
        time.sleep(1.5)
    raise AssertionError(f"Service {service_key} did not return healthy in {timeout_sec}s")


def main():
    budi_token = login("budi@campus.ac.id", "mahasiswa123")
    petugas_token = login("petugas@campus.ac.id", "petugas123")

    print("\n=== SIMULATION 1: Resolution Service & Consumer DOWN ===")
    run_cmd(["docker", "compose", "stop", "resolution-service", "resolution-consumer"])
    try:
        corr_id = f"fail-sim-res-{int(time.time())}"
        status, created, _ = request(
            "POST",
            "/complaints",
            {
                "title": "Simulasi Outbox Saat Resolution Mati",
                "category": "Administrasi",
                "description": "Pengaduan dibuat saat resolution-service dan consumer dimatikan.",
            },
            token=budi_token,
            headers={"x-correlation-id": corr_id},
        )
        assert status == 201, f"Expected 201 even when resolution down, got {status}: {created}"
        cid = created["data"]["id"]
        print(f"PASS [complaint created while resolution down]: {cid}")

        # Verify history endpoint gracefully returns 503 while resolution is down
        h_status, h_body, _ = request("GET", f"/complaints/{cid}/history", token=budi_token)
        assert h_status == 503, f"Expected 503 for history while resolution down, got {h_status}"
        print(f"PASS [history returned friendly 503]: {h_body.get('message')}")
    finally:
        run_cmd(["docker", "compose", "start", "resolution-service", "resolution-consumer"])

    wait_healthy("resolution-service")
    deadline = time.time() + 25
    recovered_history = None
    while time.time() < deadline:
        s, h, _ = request("GET", f"/complaints/{cid}/history", token=budi_token)
        if s == 200 and h and len(h.get("data", [])) >= 1:
            recovered_history = h["data"]
            break
        time.sleep(1)

    assert recovered_history is not None, "Queued complaint.created event was NOT processed after recovery!"
    print(f"PASS [event processed after recovery]: eventType={recovered_history[0]['eventType']} status={recovered_history[0]['newStatus']} corrId={recovered_history[0]['correlationId']}")

    print("\n=== SIMULATION 2: Complaint Service DOWN (Timeout & Circuit Breaker) ===")
    run_cmd(["docker", "compose", "stop", "complaint-service"])
    try:
        # Send 4 PATCH requests to trigger Circuit Breaker inside Resolution Service (threshold=3)
        for i in range(1, 5):
            st, body, elapsed_ms = request(
                "PATCH",
                f"/complaints/{WIREFRAME_C1}/status",
                {"status": "selesai", "note": f"Percobaan ke-{i} saat complaint-service mati"},
                token=petugas_token,
                headers={"x-correlation-id": f"fail-sim-comp-{i}"},
            )
            assert st == 503, f"Expected 503 on attempt {i}, got {st}: {body}"
            print(f"PASS [attempt {i} -> HTTP {st} in {elapsed_ms}ms]: {body.get('message')}")

        # Verify Auth & Resolution history (reading local Mongo) still work!
        s_me, _, _ = request("GET", "/auth/me", token=budi_token)
        assert s_me == 200, f"Expected auth-service healthy, got {s_me}"
        s_hist, _, _ = request("GET", f"/complaints/{WIREFRAME_C1}/history", token=budi_token)
        assert s_hist == 200, f"Expected cached/local Mongo history still readable (200), got {s_hist}"
        print("PASS [graceful degradation]: /auth/me=200 & local Mongo history=200 while complaint-service is DOWN")
    finally:
        run_cmd(["docker", "compose", "start", "complaint-service"])

    wait_healthy("complaint-service")
    print("PASS [complaint-service recovered and healthy]")
    print("\nALL FAILURE SIMULATIONS PASSED!")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"\nFAILURE SIMULATION FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
