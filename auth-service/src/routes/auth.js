const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool } = require('../db');
const logger = require('../logger');

const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '8h';

if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}

router.post('/login', async (req, res) => {
  const correlationId = req.correlationId;
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!email || !password) {
    logger.warn({ correlationId, action: 'auth.login', status: 400, error: 'Email and password required' });
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Email dan password wajib diisi.' });
  }

  try {
    const result = await pool.query(
      `SELECT id, name, email, identity_number, password_hash, role
       FROM users
       WHERE email = $1`,
      [email]
    );

    const user = result.rows[0];
    if (!user) {
      logger.warn({ correlationId, action: 'auth.login', status: 401, error: 'Invalid credentials', meta: { email } });
      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Email atau password salah.' });
    }

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      logger.warn({ correlationId, action: 'auth.login', status: 401, error: 'Invalid credentials', meta: { email } });
      return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Email atau password salah.' });
    }

    const payload = {
      sub: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      identityNumber: user.identity_number,
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

    logger.info({
      correlationId,
      action: 'auth.login',
      status: 200,
      meta: { userId: user.id, role: user.role },
    });

    return res.status(200).json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        identityNumber: user.identity_number,
      },
    });
  } catch (err) {
    logger.error({ correlationId, action: 'auth.login', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Terjadi kesalahan pada layanan autentikasi.' });
  }
});

router.get('/me', async (req, res) => {
  const correlationId = req.correlationId;
  const authHeader = req.headers.authorization || '';

  if (!authHeader.startsWith('Bearer ')) {
    logger.warn({ correlationId, action: 'auth.me', status: 401, error: 'Missing bearer token' });
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Token autentikasi tidak ditemukan.' });
  }

  const token = authHeader.slice(7).trim();
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      `SELECT id, name, email, identity_number, role
       FROM users
       WHERE id = $1`,
      [decoded.sub]
    );

    const user = result.rows[0];
    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Akun tidak ditemukan.' });
    }

    return res.status(200).json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        identityNumber: user.identity_number,
      },
    });
  } catch (err) {
    logger.warn({ correlationId, action: 'auth.me', status: 401, error: 'Invalid or expired token' });
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Token tidak valid atau sudah kedaluwarsa.' });
  }
});

module.exports = router;
