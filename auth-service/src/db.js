const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const logger = require('./logger');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Deterministic IDs so complaint-service & resolution-service seeds stay consistent
// without any cross-database foreign keys.
const SEED_USERS = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Budi Santoso',
    email: 'budi@campus.ac.id',
    identityNumber: '2201001',
    password: process.env.SEED_STUDENT_PASSWORD || 'mahasiswa123',
    role: 'mahasiswa',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Ani Wijaya',
    email: 'ani@campus.ac.id',
    identityNumber: '2201002',
    password: process.env.SEED_STUDENT_PASSWORD || 'mahasiswa123',
    role: 'mahasiswa',
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Siti Rahma',
    email: 'petugas@campus.ac.id',
    identityNumber: '198501012010012001',
    password: process.env.SEED_OFFICER_PASSWORD || 'petugas123',
    role: 'petugas',
  },
];

async function initDb() {
  const maxRetries = 10;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await pool.query('SELECT 1');
      break;
    } catch (err) {
      logger.warn({
        action: 'db.connect.retry',
        status: attempt,
        error: err.message,
      });
      if (attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(120) UNIQUE NOT NULL,
      identity_number VARCHAR(30) UNIQUE,
      password_hash TEXT NOT NULL,
      role VARCHAR(20) NOT NULL CHECK (role IN ('mahasiswa', 'petugas')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  for (const user of SEED_USERS) {
    const hash = await bcrypt.hash(user.password, 10);
    await pool.query(
      `INSERT INTO users (id, name, email, identity_number, password_hash, role)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (email) DO NOTHING`,
      [user.id, user.name, user.email, user.identityNumber, hash, user.role]
    );
  }

  logger.info({ action: 'db.init', status: 'ok', meta: { seededUsers: SEED_USERS.length } });
}

module.exports = { pool, initDb };
