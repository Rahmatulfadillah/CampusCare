const { Pool } = require('pg');
const logger = require('./logger');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Exact 3 complaints matching the wireframe, owned by Budi Santoso (auth-service seed).
const SEED_COMPLAINTS = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    title: 'AC ruang kelas rusak',
    category: 'Fasilitas',
    description: 'AC di ruang kelas R.302 tidak dingin dan mengeluarkan bunyi bising saat jam kuliah pagi.',
    status: 'diproses',
    studentId: '11111111-1111-4111-8111-111111111111',
    studentName: 'Budi Santoso',
    version: 2,
    createdAt: '2026-12-28T02:00:00.000Z',
    updatedAt: '2026-12-29T04:30:00.000Z',
  },
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
    title: 'Koneksi Wi-Fi lambat',
    category: 'Infrastruktur',
    description: 'Jaringan Wi-Fi di area perpustakaan lantai 2 sangat lambat dan sering terputus sejak awal minggu.',
    status: 'diproses',
    studentId: '11111111-1111-4111-8111-111111111111',
    studentName: 'Budi Santoso',
    version: 2,
    createdAt: '2026-12-29T01:15:00.000Z',
    updatedAt: '2026-12-30T03:00:00.000Z',
  },
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
    title: 'Kesalahan data akademik',
    category: 'Akademik',
    description: 'SKS mata kuliah Pemrograman Web pada kartu hasil studi belum sesuai dengan KRS yang disetujui.',
    status: 'selesai',
    studentId: '11111111-1111-4111-8111-111111111111',
    studentName: 'Budi Santoso',
    version: 3,
    createdAt: '2026-12-25T03:00:00.000Z',
    updatedAt: '2026-12-27T07:00:00.000Z',
  },
];

async function initDb() {
  const maxRetries = 10;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await pool.query('SELECT 1');
      break;
    } catch (err) {
      logger.warn({ action: 'db.connect.retry', status: attempt, error: err.message });
      if (attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS complaints (
      id UUID PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      category VARCHAR(30) NOT NULL CHECK (category IN ('Akademik', 'Administrasi', 'Fasilitas', 'Infrastruktur')),
      description TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'diajukan' CHECK (status IN ('diajukan', 'diproses', 'selesai')),
      student_id UUID NOT NULL,
      student_name VARCHAR(100) NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS outbox_events (
      id UUID PRIMARY KEY,
      event_id UUID UNIQUE NOT NULL,
      event_type VARCHAR(50) NOT NULL,
      routing_key VARCHAR(80) NOT NULL,
      payload JSONB NOT NULL,
      correlation_id VARCHAR(100) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      published_at TIMESTAMPTZ
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_outbox_pending
    ON outbox_events (status, created_at)
    WHERE status = 'PENDING';
  `);

  // Tracks idempotent status-change requests so retries/reconciliation never double-apply
  // or misreport a previously committed transition as 409 Conflict.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS status_change_requests (
      request_id UUID PRIMARY KEY,
      complaint_id UUID NOT NULL,
      previous_status VARCHAR(20) NOT NULL,
      new_status VARCHAR(20) NOT NULL,
      resulting_version INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  for (const c of SEED_COMPLAINTS) {
    await pool.query(
      `INSERT INTO complaints
        (id, title, category, description, status, student_id, student_name, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO NOTHING`,
      [c.id, c.title, c.category, c.description, c.status, c.studentId, c.studentName, c.version, c.createdAt, c.updatedAt]
    );
  }

  logger.info({ action: 'db.init', status: 'ok', meta: { seededComplaints: SEED_COMPLAINTS.length } });
}

module.exports = { pool, initDb };
