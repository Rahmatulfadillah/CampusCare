const crypto = require('crypto');
const express = require('express');
const { pool } = require('../db');
const { flushOutboxOnce } = require('../outboxRelay');
const logger = require('../logger');

const VALID_CATEGORIES = ['Akademik', 'Administrasi', 'Fasilitas', 'Infrastruktur'];
const VALID_STATUSES = ['diajukan', 'diproses', 'selesai'];
const ALLOWED_TRANSITIONS = {
  diajukan: 'diproses',
  diproses: 'selesai',
};
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;

function mapComplaint(row) {
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    description: row.description,
    status: row.status,
    studentId: row.student_id,
    studentName: row.student_name,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getUserFromHeaders(req) {
  const id = req.headers['x-user-id'];
  const name = req.headers['x-user-name'];
  const role = req.headers['x-user-role'];
  if (!id || !role) return null;
  return { id, name: name || 'Pengguna', role };
}

function requireUser(req, res, next) {
  const user = getUserFromHeaders(req);
  if (!user) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Identitas pengguna tidak ditemukan.' });
  }
  req.user = user;
  next();
}

function requireInternalKey(req, res, next) {
  const key = req.headers['x-internal-key'];
  if (!INTERNAL_API_KEY || key !== INTERNAL_API_KEY) {
    logger.warn({ correlationId: req.correlationId, action: 'internal.auth', status: 403, error: 'Invalid internal key' });
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Akses internal ditolak.' });
  }
  next();
}

const publicRouter = express.Router();
publicRouter.use(requireUser);

publicRouter.get('/summary', async (req, res) => {
  try {
    const isStudent = req.user.role === 'mahasiswa';
    const result = isStudent
      ? await pool.query(
          `SELECT status, COUNT(*)::int AS count
           FROM complaints
           WHERE student_id = $1
           GROUP BY status`,
          [req.user.id]
        )
      : await pool.query(
          `SELECT status, COUNT(*)::int AS count
           FROM complaints
           GROUP BY status`
        );

    const summary = { total: 0, diajukan: 0, diproses: 0, selesai: 0 };
    for (const row of result.rows) {
      summary[row.status] = row.count;
      summary.total += row.count;
    }

    return res.status(200).json(summary);
  } catch (err) {
    logger.error({ correlationId: req.correlationId, action: 'complaints.summary', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal memuat ringkasan pengaduan.' });
  }
});

publicRouter.get('/', async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    if (req.user.role === 'mahasiswa') {
      params.push(req.user.id);
      conditions.push(`student_id = $${params.length}`);
    }

    if (req.query.status) {
      const status = String(req.query.status).toLowerCase();
      if (!VALID_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Filter status tidak valid.' });
      }
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }

    if (req.query.category) {
      const category = String(req.query.category);
      if (!VALID_CATEGORIES.includes(category)) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Filter kategori tidak valid.' });
      }
      params.push(category);
      conditions.push(`category = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT * FROM complaints ${whereClause} ORDER BY created_at DESC`,
      params
    );

    return res.status(200).json({ data: result.rows.map(mapComplaint) });
  } catch (err) {
    logger.error({ correlationId: req.correlationId, action: 'complaints.list', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal memuat daftar pengaduan.' });
  }
});

publicRouter.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'ID pengaduan tidak valid.' });
  }

  try {
    const result = await pool.query('SELECT * FROM complaints WHERE id = $1', [id]);
    const complaint = result.rows[0];

    if (!complaint) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Pengaduan tidak ditemukan.' });
    }

    if (req.user.role === 'mahasiswa' && complaint.student_id !== req.user.id) {
      logger.warn({
        correlationId: req.correlationId,
        action: 'complaints.detail.forbidden',
        status: 403,
        meta: { complaintId: id, requesterId: req.user.id },
      });
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Anda tidak memiliki akses ke pengaduan ini.',
      });
    }

    return res.status(200).json({ data: mapComplaint(complaint) });
  } catch (err) {
    logger.error({ correlationId: req.correlationId, action: 'complaints.detail', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal memuat detail pengaduan.' });
  }
});

publicRouter.post('/', async (req, res) => {
  if (req.user.role !== 'mahasiswa') {
    return res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Hanya mahasiswa yang dapat membuat pengaduan baru.',
    });
  }

  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const category = typeof req.body?.category === 'string' ? req.body.category.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';

  if (!title || title.length < 3 || title.length > 200) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Judul wajib diisi (3-200 karakter).' });
  }
  if (!VALID_CATEGORIES.includes(category)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: `Kategori harus salah satu dari: ${VALID_CATEGORIES.join(', ')}.`,
    });
  }
  if (!description || description.length < 5) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Deskripsi minimal 5 karakter.' });
  }

  const complaintId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const eventPayload = {
    eventId,
    eventType: 'complaint.created',
    occurredAt: nowIso,
    correlationId: req.correlationId,
    version: 1,
    data: {
      complaintId,
      title,
      category,
      description,
      status: 'diajukan',
      studentId: req.user.id,
      studentName: req.user.name,
      createdAt: nowIso,
    },
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const inserted = await client.query(
      `INSERT INTO complaints
        (id, title, category, description, status, student_id, student_name, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'diajukan', $5, $6, 1, $7, $7)
       RETURNING *`,
      [complaintId, title, category, description, req.user.id, req.user.name, nowIso]
    );

    await client.query(
      `INSERT INTO outbox_events
        (id, event_id, event_type, routing_key, payload, correlation_id, status)
       VALUES ($1, $2, 'complaint.created', $3, $4::jsonb, $5, 'PENDING')`,
      [
        outboxId,
        eventId,
        process.env.RABBITMQ_ROUTING_KEY || 'complaint.created',
        JSON.stringify(eventPayload),
        req.correlationId,
      ]
    );

    await client.query('COMMIT');

    logger.info({
      correlationId: req.correlationId,
      action: 'complaints.create',
      status: 201,
      meta: { complaintId, eventId, category, studentId: req.user.id },
    });

    // Trigger relay asynchronously without blocking the HTTP response.
    setImmediate(() => {
      flushOutboxOnce().catch(() => {});
    });

    return res.status(201).json({ data: mapComplaint(inserted.rows[0]) });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ correlationId: req.correlationId, action: 'complaints.create', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal menyimpan pengaduan.' });
  } finally {
    client.release();
  }
});

// ========================
// Internal Service Routes
// ========================
const internalRouter = express.Router();
internalRouter.use(requireInternalKey);

// Registered before '/:id' so Express matches status-requests lookup properly.
internalRouter.get('/status-requests/:requestId', async (req, res) => {
  const { requestId } = req.params;
  if (!UUID_REGEX.test(requestId)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'requestId tidak valid.' });
  }

  try {
    const result = await pool.query(
      `SELECT r.request_id, r.complaint_id, r.previous_status, r.new_status, r.resulting_version, r.created_at,
              c.student_id
       FROM status_change_requests r
       LEFT JOIN complaints c ON c.id = r.complaint_id
       WHERE r.request_id = $1`,
      [requestId]
    );
    const row = result.rows[0];
    if (!row) {
      return res.status(404).json({ found: false, requestId });
    }
    return res.status(200).json({
      found: true,
      requestId: row.request_id,
      complaintId: row.complaint_id,
      studentId: row.student_id,
      previousStatus: row.previous_status,
      newStatus: row.new_status,
      resultingVersion: row.resulting_version,
      createdAt: row.created_at,
    });
  } catch (err) {
    logger.error({ correlationId: req.correlationId, action: 'internal.status_requests.get', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal mengecek status requestId.' });
  }
});

internalRouter.get('/:id', async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'ID pengaduan tidak valid.' });
  }

  try {
    const result = await pool.query('SELECT * FROM complaints WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Pengaduan tidak ditemukan.' });
    }
    return res.status(200).json({ data: mapComplaint(result.rows[0]) });
  } catch (err) {
    logger.error({ correlationId: req.correlationId, action: 'internal.complaints.get', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal mengambil data pengaduan.' });
  }
});

internalRouter.patch('/:id/status', async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'ID pengaduan tidak valid.' });
  }

  const nextStatus = typeof req.body?.status === 'string' ? req.body.status.trim().toLowerCase() : '';
  if (!VALID_STATUSES.includes(nextStatus)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: `Status harus salah satu dari: ${VALID_STATUSES.join(', ')}.`,
    });
  }

  const rawRequestId = req.body?.requestId || req.headers['x-request-id'] || req.headers['idempotency-key'] || null;
  const requestId = rawRequestId ? String(rawRequestId).trim() : null;
  if (requestId && !UUID_REGEX.test(requestId)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'requestId harus berupa UUID valid.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Idempotency check: if this requestId already committed, return the original result
    if (requestId) {
      const existingReq = await client.query(
        'SELECT * FROM status_change_requests WHERE request_id = $1',
        [requestId]
      );
      if (existingReq.rows.length > 0) {
        const rec = existingReq.rows[0];
        if (rec.complaint_id !== id) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: 'REQUEST_ID_CONFLICT',
            message: 'requestId sudah digunakan untuk pengaduan lain.',
          });
        }
        const compRes = await client.query('SELECT * FROM complaints WHERE id = $1', [id]);
        await client.query('COMMIT');
        logger.info({
          correlationId: req.correlationId,
          action: 'internal.complaints.status.idempotent_replay',
          status: 200,
          meta: { complaintId: id, requestId, from: rec.previous_status, to: rec.new_status },
        });
        return res.status(200).json({
          data: mapComplaint(compRes.rows[0]),
          previousStatus: rec.previous_status,
          newStatus: rec.new_status,
          resultingVersion: rec.resulting_version,
          idempotentReplay: true,
        });
      }
    }

    const currentResult = await client.query('SELECT * FROM complaints WHERE id = $1 FOR UPDATE', [id]);
    const current = currentResult.rows[0];
    if (!current) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Pengaduan tidak ditemukan.' });
    }

    const expectedNext = ALLOWED_TRANSITIONS[current.status];
    if (nextStatus !== expectedNext) {
      await client.query('ROLLBACK');
      const reason =
        current.status === 'selesai'
          ? 'Pengaduan sudah selesai dan status tidak dapat diubah lagi.'
          : nextStatus === current.status
            ? `Status pengaduan saat ini sudah "${current.status}".`
            : `Transisi status tidak diizinkan: "${current.status}" → "${nextStatus}". Status hanya boleh berurutan: diajukan → diproses → selesai.`;

      logger.warn({
        correlationId: req.correlationId,
        action: 'internal.complaints.status.conflict',
        status: 409,
        error: reason,
        meta: { complaintId: id, requestId, from: current.status, to: nextStatus },
      });

      return res.status(409).json({
        error: 'INVALID_STATUS_TRANSITION',
        message: reason,
        currentStatus: current.status,
        requestedStatus: nextStatus,
      });
    }

    const updatedResult = await client.query(
      `UPDATE complaints
       SET status = $2, version = version + 1, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, nextStatus]
    );
    const updated = updatedResult.rows[0];

    if (requestId) {
      await client.query(
        `INSERT INTO status_change_requests
          (request_id, complaint_id, previous_status, new_status, resulting_version)
         VALUES ($1, $2, $3, $4, $5)`,
        [requestId, id, current.status, nextStatus, updated.version]
      );
    }

    await client.query('COMMIT');

    logger.info({
      correlationId: req.correlationId,
      action: 'internal.complaints.status.updated',
      status: 200,
      meta: { complaintId: id, requestId, from: current.status, to: nextStatus, version: updated.version },
    });

    return res.status(200).json({
      data: mapComplaint(updated),
      previousStatus: current.status,
      newStatus: nextStatus,
      resultingVersion: updated.version,
      idempotentReplay: false,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ correlationId: req.correlationId, action: 'internal.complaints.status', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal memperbarui status pengaduan.' });
  } finally {
    client.release();
  }
});

// Compensating action called by Resolution Service if writing history to MongoDB fails
// after the status was already updated in Complaint Service.
internalRouter.post('/:id/status/revert', async (req, res) => {
  const { id } = req.params;
  const { previousStatus, currentStatus, expectedVersion, requestId } = req.body || {};

  if (!UUID_REGEX.test(id) || !VALID_STATUSES.includes(previousStatus) || !VALID_STATUSES.includes(currentStatus)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Payload revert tidak valid.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query(
      `UPDATE complaints
       SET status = $2, version = version + 1, updated_at = NOW()
       WHERE id = $1 AND status = $3 AND version = $4
       RETURNING *`,
      [id, previousStatus, currentStatus, Number(expectedVersion)]
    );

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      logger.warn({
        correlationId: req.correlationId,
        action: 'internal.complaints.revert.skipped',
        status: 409,
        meta: { complaintId: id, requestId, previousStatus, currentStatus, expectedVersion },
      });
      return res.status(409).json({
        error: 'REVERT_CONFLICT',
        message: 'Status pengaduan sudah berubah oleh proses lain, revert dilewati.',
      });
    }

    if (requestId && UUID_REGEX.test(String(requestId))) {
      await client.query('DELETE FROM status_change_requests WHERE request_id = $1', [String(requestId)]);
    }

    await client.query('COMMIT');

    logger.warn({
      correlationId: req.correlationId,
      action: 'internal.complaints.reverted',
      status: 200,
      meta: { complaintId: id, requestId, from: currentStatus, to: previousStatus },
    });

    return res.status(200).json({ data: mapComplaint(result.rows[0]) });
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ correlationId: req.correlationId, action: 'internal.complaints.revert', status: 500, error: err });
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Gagal melakukan revert status.' });
  } finally {
    client.release();
  }
});

module.exports = { publicRouter, internalRouter };
