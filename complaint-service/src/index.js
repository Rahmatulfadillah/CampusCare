const crypto = require('crypto');
const express = require('express');
const { pool, initDb } = require('./db');
const { publicRouter, internalRouter } = require('./routes/complaints');
const { startOutboxRelay, stopOutboxRelay } = require('./outboxRelay');
const logger = require('./logger');

const PORT = Number(process.env.PORT || 3002);
const app = express();

app.use(express.json());

app.use((req, res, next) => {
  const correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();
  req.correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);

  const startedAt = Date.now();
  res.on('finish', () => {
    if (req.path === '/health') return;
    logger.info({
      correlationId,
      action: `${req.method} ${req.path}`,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
    });
  });

  next();
});

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.status(200).json({ status: 'ok', service: 'complaint-service' });
  } catch (err) {
    logger.error({ correlationId: req.correlationId, action: 'health', status: 503, error: err });
    res.status(503).json({ status: 'error', service: 'complaint-service' });
  }
});

app.use('/complaints', publicRouter);
app.use('/internal/complaints', internalRouter);

app.use((req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', message: 'Endpoint tidak ditemukan.' });
});

app.use((err, req, res, _next) => {
  logger.error({ correlationId: req.correlationId, action: `${req.method} ${req.path}`, status: 500, error: err });
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Terjadi kesalahan internal.' });
});

async function start() {
  await initDb();
  startOutboxRelay();

  const server = app.listen(PORT, () => {
    logger.info({ action: 'server.start', status: 'ok', meta: { port: PORT } });
  });

  const shutdown = () => {
    logger.info({ action: 'server.shutdown', status: 'stopping' });
    server.close(async () => {
      await stopOutboxRelay();
      await pool.end();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  logger.error({ action: 'server.start', status: 'failed', error: err });
  process.exit(1);
});
