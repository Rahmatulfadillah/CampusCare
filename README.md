# CampusCare — Student Complaint Management System (Microservices)

Sistem pengaduan mahasiswa berbasis **microservices** yang sederhana, rapi, tahan gangguan (*resilient*), dan mudah dijelaskan saat presentasi kuliah.

---

## Arsitektur Sistem & Susunan Sistem

```mermaid
flowchart LR
    U["Browser\n(Mahasiswa / Petugas)"] --> FE["Frontend\nReact + Vite + Nginx\n(:5173)"]
    FE -- "HTTP /api/*" --> GW["API Gateway\nExpress (:8080)\nJWT · RBAC · CorrelationID\nTimeout · Retry · CB"]

    GW -- "REST" --> AUTH["Auth Service\nExpress (:3001)"]
    GW -- "REST" --> COMP["Complaint Service\nExpress (:3002)"]
    GW -- "REST" --> RES["Resolution Service\nPython Flask (:5000)"]

    AUTH --> ADB[("auth-db\nPostgreSQL")]
    COMP --> CDB[("complaint-db\nPostgreSQL\n+ outbox_events")]
    RES --> RDB[("resolution-db\nMongoDB")]

    RES -- "Sync REST\nPATCH /internal/.../status\n(+ Circuit Breaker)" --> COMP
    COMP -- "Outbox Relay\ncomplaint.created" --> RMQ[["RabbitMQ\ndurable queue + DLQ"]]
    RMQ -- "Manual Ack\nIdempotent" --> CON["Resolution Consumer\nPython"]
    CON --> RDB
```

### Susunan Komponen (10 Container)

| Komponen / Container | Teknologi | Port Internal | Port Host | Peran Utama |
|---|---|---|---|---|
| `campuscare-frontend` | React + Vite + Nginx | `80` | `5173` | Antarmuka pengguna (SPA) & reverse proxy `/api/*` ke Gateway |
| `campuscare-api-gateway` | Node.js (Express) | `8080` | `8080` | Satu-satunya pintu masuk API: JWT, RBAC, `correlationId`, timeout/retry/CB |
| `campuscare-auth-service` | Node.js (Express) | `3001` | *Internal* | Login, verifikasi bcrypt, dan penerbitan token JWT |
| `campuscare-auth-db` | PostgreSQL 16 | `5432` | *Internal* | Database khusus Auth Service (tabel `users`) |
| `campuscare-complaint-service` | Node.js (Express) | `3002` | *Internal* | CRUD pengaduan, validasi urutan status (`409`), Outbox Relay ke RabbitMQ |
| `campuscare-complaint-db` | PostgreSQL 16 | `5432` | *Internal* | Database khusus Complaint Service (`complaints`, `outbox_events`) |
| `campuscare-resolution-service` | Python Flask + Gunicorn | `5000` | *Internal* | API riwayat, tanggapan petugas, & ubah status (sync ke Complaint Service) |
| `campuscare-resolution-consumer` | Python + Pika | — | *Internal* | Consumer event `complaint.created` (durable, *manual ack*, idempotent) |
| `campuscare-resolution-db` | MongoDB 7 | `27017` | *Internal* | Database khusus Resolution (`complaint_histories`, `processed_events`) |
| `campuscare-rabbitmq` | RabbitMQ 3 Management | `5672` | `15672` (UI) | Message broker untuk komunikasi asinkron antarservice |

### Alur Komunikasi Utama

1. **Login & Autentikasi (Sync):** Browser → Frontend (Nginx) → API Gateway → Auth Service → `auth-db`. JWT dikembalikan ke browser dan dikirim pada header `Authorization: Bearer <token>` untuk setiap request berikutnya.
2. **Buat Pengaduan (Async — Outbox Pattern):** Mahasiswa kirim `POST /api/complaints` → API Gateway → Complaint Service menyimpan baris `complaints` dan `outbox_events` dalam **satu transaksi PostgreSQL** → Outbox Relay mem-publish event `complaint.created` ke RabbitMQ → `resolution-consumer` membuat riwayat awal `"diajukan"` di MongoDB secara idempotent.
3. **Ubah Status (Sync + Compensating Revert):** Petugas kirim `PATCH /api/complaints/:id/status` → API Gateway → Resolution Service memanggil `PATCH /internal/complaints/:id/status` pada Complaint Service untuk validasi urutan (`diajukan → diproses → selesai`) → jika valid, simpan riwayat ke MongoDB dengan nama petugas dari JWT; jika gagal simpan ke MongoDB, status di-revert agar tetap konsisten.

### Struktur Folder Proyek

```text
CampusCare/
├── api-gateway/          # Express Gateway (JWT, RBAC, logging, resilience)
├── auth-service/         # Express + PostgreSQL (login, bcrypt, JWT)
├── complaint-service/    # Express + PostgreSQL + RabbitMQ Outbox Relay
├── resolution-service/   # Python Flask + MongoDB + RabbitMQ Consumer
├── frontend/             # React + Vite + Nginx (UI monokrom sesuai wireframe)
├── tests/
│   ├── e2e_test.py       # Tes E2E & negatif lewat API Gateway
│   └── failure_test.py   # Simulasi outage Resolution & Complaint Service
├── .env.example          # Template variabel environment
├── docker-compose.yml    # Orkestrasi seluruh layanan, volume, & healthcheck
└── README.md             # Dokumentasi proyek
```

### Keputusan Desain Utama
- **Single Entry Point:** Hanya Frontend (`:5173`), API Gateway (`:8080`), dan RabbitMQ Management UI (`:15672`) yang diekspos ke host. Seluruh service internal dan database hanya berada di jaringan internal `campuscare-network`.
- **Database per Service:** `auth-db` (PostgreSQL), `complaint-db` (PostgreSQL), dan `resolution-db` (MongoDB) terpisah sepenuhnya tanpa akses lintas database.
- **Identitas dari JWT:** Gateway memverifikasi JWT, menghapus header `x-user-*` dari klien (anti-spoofing), lalu menyuntikkan identitas resmi ke service internal. Nama petugas pada riwayat selalu berasal dari JWT.
- **Konsistensi Data:**
  - *Async (Outbox Pattern + Consumer Safe Order):* Saat mahasiswa membuat pengaduan, baris `complaints` dan `outbox_events` disimpan dalam **satu transaksi PostgreSQL**. Relay mengirim event `complaint.created` ke RabbitMQ dengan *publisher confirms* dan pesan *persistent*. Consumer Python memakai *manual ack*, **menyimpan riwayat ke `complaint_histories` terlebih dulu** (idempotent lewat *unique partial index*), baru menandai `eventId` di `processed_events` agar redelivery setelah crash tidak pernah kehilangan riwayat.
  - *Sync (Idempotent `requestId` + Pending Reconciliation):* Saat petugas mengubah status, Resolution Service mencatat intent `PENDING` di `pending_status_changes` (dengan `requestId` UUID) **sebelum** memanggil Complaint Service. Complaint Service menyimpan `requestId` di `status_change_requests` dalam transaksi yang sama sehingga replay tidak menghasilkan `409` palsu. Jika respons timeout atau terjadi crash di tengah proses, background reconciler mengecek `GET /internal/complaints/status-requests/:requestId` tiap `5s` untuk melengkapi riwayat yang hilang atau menandai `NOT_APPLIED`. Jika penulisan riwayat gagal saat itu juga, dilakukan *compensating revert* (`POST /internal/complaints/:id/status/revert`).
- **Resilience:** Timeout (`3s` untuk Auth/Complaint, `12s` untuk route Resolution di API Gateway agar lebih panjang dari total timeout+retry internal Resolution `3×3s + 0.6s = 9.6s`), retry dengan *exponential backoff* **hanya** untuk metode idempotent (`GET`/`HEAD`), dan Circuit Breaker (*threshold* 3 kegagalan beruntun, *cooldown* `15s`). Gunicorn pada `resolution-service` dijalankan dengan `--workers 1 --threads 8` agar state circuit breaker dan reconciler konsisten.
- **Structured Logging (JSON):** Setiap service mencetak log JSON satu baris (`timestamp`, `level`, `service`, `correlationId`, `action`, `status`, `error`) dengan redaksi otomatis untuk field sensitif (`password`, `token`, `authorization`, `secret`, `x-internal-key`).

---

## Cara Menjalankan

### Prasyarat
- **Docker Desktop** (Windows/macOS) atau **Docker Engine + Docker Compose v2** (Linux) dalam keadaan aktif.
- Port lokal `5173`, `8080`, dan `15672` belum dipakai aplikasi lain.

### 1. Siapkan Environment Variable
**Wajib** menyalin `.env.example` menjadi `.env` sebelum menjalankan aplikasi (file `.env` tidak ikut disimpan di repository Git):
- **Linux / macOS / Git Bash:**
  ```bash
  cp .env.example .env
  ```
- **Windows PowerShell:**
  ```powershell
  Copy-Item .env.example .env
  ```

### 2. Bangun & Jalankan Semua Service
Jalankan di folder root proyek (`d:\CampusCare`):
```bash
docker compose up --build
```
*(Tambahkan `-d` jika ingin berjalan di latar belakang: `docker compose up -d --build`.)*

### 3. Verifikasi Status Layanan
Tunggu hingga seluruh container berstatus `healthy`:
```bash
docker compose ps
```
Atau cek agregasi status lewat API Gateway:
```bash
curl http://localhost:8080/api/health
```

### 4. Akses Aplikasi
- **Frontend:** `http://localhost:5173`
- **API Gateway:** `http://localhost:8080/api/health`
- **RabbitMQ Management:** `http://localhost:15672` (`campuscare` / `campuscare_rmq_pass`)

### 5. Menjalankan Pengujian
- **Tes End-to-End & Negatif:**
  ```bash
  python tests/e2e_test.py
  ```
  *(Di Windows tanpa perintah `python` di PATH, bisa gunakan: `py tests/e2e_test.py` atau jalankan lewat container `resolution-service`.)*
- **Simulasi Kegagalan (Outbox & Circuit Breaker):**
  ```bash
  py tests/failure_test.py
  ```

### 6. Perintah Operasional Berguna
```bash
# Melihat log terstruktur JSON per service
docker compose logs -f api-gateway
docker compose logs -f complaint-service
docker compose logs -f resolution-service resolution-consumer

# Menghentikan semua container (data database tetap tersimpan di volume)
docker compose down

# Menghentikan sekaligus mereset seluruh database & queue ke data seed awal
docker compose down -v
docker compose up -d --build
```

---

## Akun Demo & Data Seed

| Role | Nama | Email | Password | NIM / NIP |
|---|---|---|---|---|
| Mahasiswa | Budi Santoso | `budi@campus.ac.id` | `mahasiswa123` | `2201001` |
| Mahasiswa | Ani Wijaya | `ani@campus.ac.id` | `mahasiswa123` | `2201002` |
| Petugas | Siti Rahma | `petugas@campus.ac.id` | `petugas123` | `198501012010012001` |

**Data seed awal (milik Budi, sesuai wireframe):**
1. `AC ruang kelas rusak` — `Fasilitas` — `Diproses`
2. `Koneksi Wi-Fi lambat` — `Infrastruktur` — `Diproses`
3. `Kesalahan data akademik` — `Akademik` — `Selesai`

Ringkasan dashboard awal: **Total: 3**, **Diproses: 2**, **Selesai: 1**.

---

## Daftar Endpoint (via API Gateway `http://localhost:8080`)

| Method | Endpoint | Role | Target Service | Keterangan |
|---|---|---|---|---|
| `GET` | `/api/health` | Publik | Gateway | Status kesehatan semua service & circuit breaker |
| `POST` | `/api/auth/login` | Publik | Auth Service | Login email/password → JWT |
| `GET` | `/api/auth/me` | Login | Auth Service | Profil user aktif |
| `GET` | `/api/complaints/summary` | Mahasiswa / Petugas | Complaint Service | `{ total, diajukan, diproses, selesai }` |
| `GET` | `/api/complaints` | Mahasiswa / Petugas | Complaint Service | Mahasiswa: miliknya; Petugas: semua (`?status=&category=`) |
| `POST` | `/api/complaints` | Mahasiswa | Complaint Service | Buat pengaduan + `outbox_events` |
| `GET` | `/api/complaints/:id` | Pemilik / Petugas | Complaint Service | Detail pengaduan (`403` jika milik orang lain) |
| `GET` | `/api/complaints/:id/history` | Pemilik / Petugas | Resolution Service | Riwayat tindak lanjut dari MongoDB |
| `POST` | `/api/complaints/:id/responses` | Petugas | Resolution Service | Tambah tanggapan (nama petugas dari JWT) |
| `PATCH` | `/api/complaints/:id/status` | Petugas | Resolution → Complaint | Ubah status berurutan (`409` jika lompat/mundur) |

**Endpoint Internal (hanya dalam Docker network, wajib header `x-internal-key`):**
- `GET /internal/complaints/:id`
- `GET /internal/complaints/status-requests/:requestId` (cek apakah `requestId` sudah *commit* untuk rekonsiliasi)
- `PATCH /internal/complaints/:id/status` (menerima `requestId` idempotent)
- `POST /internal/complaints/:id/status/revert`

---

## Format Event RabbitMQ (`complaint.created`)

- Exchange: `campuscare.events` (`topic`, durable)
- Queue: `resolution.complaint.created` (durable, *dead-letter exchange*: `campuscare.events.dlx`)
- Dead-letter queue: `resolution.complaint.created.dlq`

```json
{
  "eventId": "b23e521b-9ed6-4d3b-83aa-c75ae5c17a6d",
  "eventType": "complaint.created",
  "occurredAt": "2027-01-01T02:59:23.093Z",
  "correlationId": "fail-sim-res-001",
  "version": 1,
  "data": {
    "complaintId": "2191d36e-e8b8-47d2-b122-f910992f49d4",
    "title": "Simulasi Outbox Saat Resolution Mati",
    "category": "Administrasi",
    "description": "Pengaduan dibuat saat resolution-service dan consumer dimatikan.",
    "status": "diajukan",
    "studentId": "11111111-1111-4111-8111-111111111111",
    "studentName": "Budi Santoso",
    "createdAt": "2027-01-01T02:59:23.093Z"
  }
}
```

---

## Hasil Pengujian Asli

### 1. Tes End-to-End & Negatif (`tests/e2e_test.py`)

Dijalankan melewati API Gateway (`http://localhost:8080/api`):

- `GET /api/health` → **200** (`status: ok`)
- Tanpa token / token invalid / header spoofed `x-user-role: petugas` → **401**
- Ani membuka detail & riwayat pengaduan Budi → **403**
- Mahasiswa mencoba ubah status / memberi tanggapan → **403**
- Petugas mencoba membuat pengaduan baru → **403**
- Mahasiswa membuat pengaduan (`corrId: e2e-happy-1798811908`) → **201**, status `diajukan`, `complaintId=8da4961d-c252-4d51-a134-89d4429e702a`
- Consumer RabbitMQ otomatis membuat riwayat awal `COMPLAINT_CREATED` dengan `correlationId` yang sama
- Lompat status `diajukan → selesai` → **409** (`INVALID_STATUS_TRANSITION`)
- Petugas memberi tanggapan dengan payload spoofing `actorName: "SPOOFED_NAME"` → **201**, tercatat sebagai **`Siti Rahma`** (dari JWT)
- Transisi `diajukan → diproses` → **200**, lalu mundur `diproses → diajukan` → **409**
- Transisi `diproses → selesai` → **200**, lalu mundur `selesai → diproses` → **409**
- Urutan timeline riwayat akhir: `['COMPLAINT_CREATED', 'RESPONSE_ADDED', 'STATUS_CHANGED', 'STATUS_CHANGED']`

### 2. Uji Crash Recovery Consumer & Rekonsiliasi `requestId`

- **Consumer crash recovery (`consumer.py`):** Event dikirim pertama kali (`historyCount=1`, `processedCount=1`), lalu marker `processed_events` dihapus (simulasi crash di antara simpan riwayat dan penandaan event). Saat event dikirim ulang: `consumer.history.duplicate` → `consumer.event.reconciled` dengan hasil tetap **`historyCount=1, processedCount=1`**.
- **Idempotent `requestId` replay:** `PATCH /api/complaints/:id/status` pertama dengan `requestId=ff4041dd-df82-4ab6-b830-0d30cdf02fa2` → **200** (`idempotentReplay=False`). Replay persis sama dengan `requestId` tersebut → **200** (`idempotentReplay=True`), `STATUS_CHANGED_count=1`.
- **Background reconciler:** `requestId=eb2e5e74-d845-4de1-b5f9-2dd8c3646079` sudah *commit* di Complaint Service (`diproses → selesai`), sementara di MongoDB hanya tersimpan `pending_status_changes` (`state=PENDING`). Reconciler otomatis memulihkan riwayat yang hilang dan mengubah status pending menjadi **`COMPLETED` (`reconciled=True`)**.

### 3. Simulasi Kegagalan (`tests/failure_test.py`)

**Simulasi 1 — `resolution-service` & `resolution-consumer` Dimatikan:**
- `POST /api/complaints` (`correlationId: fail-sim-res-1798811961`) → **HTTP 201** (`7dc7be3c-52b1-4544-8d94-9fc44b925bd5`)
- `GET /api/complaints/:id/history` → **HTTP 503** (`Layanan resolution-service sedang tidak tersedia. Silakan coba beberapa saat lagi.`)
- Setelah dinyalakan kembali: event otomatis diproses (`eventType=COMPLAINT_CREATED status=diajukan corrId=fail-sim-res-1798811961`)

**Simulasi 2 — `complaint-service` Dimatikan (Timeout, Circuit Breaker, & Reconciler):**
- Percobaan 1 `PATCH /status`: **HTTP 503** dalam **2651ms** (`Permintaan ditandai pending untuk rekonsiliasi otomatis.`)
- Percobaan 2 `PATCH /status`: **HTTP 503** dalam **2325ms**
- Percobaan 3 `PATCH /status`: **HTTP 503** dalam **2320ms** → Circuit breaker berubah ke **`OPEN`** (`failures: 3`)
- Percobaan 4 `PATCH /status`: **HTTP 503** dalam **16ms** (fail-fast dari circuit breaker, satu worker Gunicorn `--workers 1 --threads 8`!)
- *Graceful degradation:* `GET /api/auth/me` tetap **200** dan riwayat lokal MongoDB `GET /api/complaints/:id/history` tetap **200** saat `complaint-service` mati
- Setelah `complaint-service` hidup kembali, reconciler otomatis memeriksa ke-4 record `PENDING` tersebut, memastikan tidak pernah ter-*commit* (`404`), lalu menandainya `reconciler.status.not_applied`, dan `/api/health` kembali **200**

---

## Potongan Log Terstruktur Asli

**Consumer Crash Recovery (`resolution-consumer`):**
```json
{"timestamp": "2027-01-01T13:59:04.399052Z", "level": "info", "service": "resolution-consumer", "correlationId": "test-consumer-crash-001", "action": "consumer.event.processed", "status": "ok", "error": null, "meta": {"eventId": "aca0e577-5222-4605-8599-282c46a17e42", "eventType": "complaint.created", "complaintId": "601cface-a428-4273-9ba0-2e2e5da56ae3"}}
{"timestamp": "2027-01-01T13:59:04.487327Z", "level": "info", "service": "resolution-consumer", "correlationId": "test-consumer-crash-001", "action": "consumer.history.duplicate", "status": "exists", "error": null, "meta": {"eventId": "aca0e577-5222-4605-8599-282c46a17e42", "complaintId": "601cface-a428-4273-9ba0-2e2e5da56ae3"}}
{"timestamp": "2027-01-01T13:59:04.490871Z", "level": "info", "service": "resolution-consumer", "correlationId": "test-consumer-crash-001", "action": "consumer.event.reconciled", "status": "ok", "error": null, "meta": {"eventId": "aca0e577-5222-4605-8599-282c46a17e42", "eventType": "complaint.created", "complaintId": "601cface-a428-4273-9ba0-2e2e5da56ae3"}}
```

**Complaint Service (Outbox published saat Resolution mati):**
```json
{"timestamp":"2027-01-01T13:59:21.368Z","level":"info","service":"complaint-service","correlationId":"fail-sim-res-1798811961","action":"complaints.create","status":201,"error":null,"meta":{"complaintId":"7dc7be3c-52b1-4544-8d94-9fc44b925bd5","eventId":"5d35cd91-590a-4218-a232-effbc4c1bd4f","category":"Administrasi","studentId":"11111111-1111-4111-8111-111111111111"}}
{"timestamp":"2027-01-01T13:59:21.416Z","level":"info","service":"complaint-service","correlationId":"fail-sim-res-1798811961","action":"outbox.published","status":"ok","error":null,"meta":{"eventId":"5d35cd91-590a-4218-a232-effbc4c1bd4f","eventType":"complaint.created","complaintId":"7dc7be3c-52b1-4544-8d94-9fc44b925bd5"}}
```

**Resolution Consumer (Event diproses setelah hidup kembali):**
```json
{"timestamp": "2027-01-01T13:59:33.065555Z", "level": "info", "service": "resolution-consumer", "correlationId": "fail-sim-res-1798811961", "action": "consumer.event.processed", "status": "ok", "error": null, "meta": {"eventId": "5d35cd91-590a-4218-a232-effbc4c1bd4f", "eventType": "complaint.created", "complaintId": "7dc7be3c-52b1-4544-8d94-9fc44b925bd5"}}
```

**Resolution Service (Rekonsiliasi & Circuit Breaker OPEN → fail-fast):**
```json
{"timestamp": "2027-01-01T13:59:08.632519Z", "level": "info", "service": "resolution-service", "correlationId": "test-reconcile-002", "action": "reconciler.status.completed", "status": 200, "error": null, "meta": {"requestId": "eb2e5e74-d845-4de1-b5f9-2dd8c3646079", "complaintId": "cbb38088-9f92-4c86-96e9-edf4025735af", "historyCreated": true}}
{"timestamp": "2027-01-01T13:59:42.483878Z", "level": "warn", "service": "resolution-service", "correlationId": "fail-sim-comp-3", "action": "circuit_breaker.open", "status": "OPEN", "error": "HTTPConnectionPool(host='complaint-service', port=3002): Max retries exceeded with url: /internal/complaints/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1/status (Caused by NameResolutionError(\"HTTPConnection(host='complaint-service', port=3002): Failed to resolve 'complaint-service' ([Errno -2] Name or service not known)\"))", "meta": {"target": "complaint-service", "failures": 3}}
{"timestamp": "2027-01-01T13:59:42.503253Z", "level": "warn", "service": "resolution-service", "correlationId": "fail-sim-comp-4", "action": "downstream.circuit_open", "status": 503, "error": null, "meta": {"target": "complaint-service", "method": "PATCH", "url": "http://complaint-service:3002/internal/complaints/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1/status"}}
{"timestamp": "2027-01-01T13:59:49.323058Z", "level": "info", "service": "resolution-service", "correlationId": "fail-sim-comp-1", "action": "reconciler.status.not_applied", "status": 404, "error": null, "meta": {"requestId": "69437d6f-1859-49ee-a15d-ef9100176317", "complaintId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"}}
```

**API Gateway (Fail-fast 12ms & graceful degradation):**
```json
{"timestamp":"2027-01-01T13:59:42.490Z","level":"info","service":"api-gateway","correlationId":"fail-sim-comp-3","action":"PATCH /api/complaints/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1/status","status":503,"error":null,"durationMs":2313,"meta":{"userId":"33333333-3333-4333-8333-333333333333","role":"petugas"}}
{"timestamp":"2027-01-01T13:59:42.507Z","level":"info","service":"api-gateway","correlationId":"fail-sim-comp-4","action":"PATCH /api/complaints/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1/status","status":503,"error":null,"durationMs":12,"meta":{"userId":"33333333-3333-4333-8333-333333333333","role":"petugas"}}
{"timestamp":"2027-01-01T13:59:42.576Z","level":"info","service":"api-gateway","correlationId":"d9f9458c-3441-4031-9722-6208c690d37e","action":"GET /api/auth/me","status":200,"error":null,"durationMs":64,"meta":{"userId":"11111111-1111-4111-8111-111111111111","role":"mahasiswa"}}
{"timestamp":"2027-01-01T13:59:42.596Z","level":"info","service":"api-gateway","correlationId":"6bcc26f1-ca2b-45d7-968b-228822332db6","action":"GET /api/complaints/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1/history","status":200,"error":null,"durationMs":10,"meta":{"userId":"11111111-1111-4111-8111-111111111111","role":"mahasiswa"}}
```

**Auth Service (tanpa password atau token di log):**
```json
{"timestamp":"2027-01-01T02:59:19.049Z","level":"info","service":"auth-service","correlationId":"858dd8f0-9cb4-4b17-9ba9-a8eaa8f0e722","action":"auth.login","status":200,"error":null,"meta":{"userId":"33333333-3333-4333-8333-333333333333","role":"petugas"}}
```
