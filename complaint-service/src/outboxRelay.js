const amqp = require('amqplib');
const { pool } = require('./db');
const logger = require('./logger');

const RABBITMQ_URL = process.env.RABBITMQ_URL;
const EXCHANGE = process.env.RABBITMQ_EXCHANGE || 'campuscare.events';
const QUEUE = process.env.RABBITMQ_QUEUE || 'resolution.complaint.created';
const ROUTING_KEY = process.env.RABBITMQ_ROUTING_KEY || 'complaint.created';
const DLX_EXCHANGE = `${EXCHANGE}.dlx`;
const DLQ_QUEUE = `${QUEUE}.dlq`;
const POLL_INTERVAL_MS = Number(process.env.OUTBOX_POLL_INTERVAL_MS || 2000);

let connection = null;
let channel = null;
let timer = null;
let isFlushing = false;

async function ensureChannel() {
  if (channel) return channel;

  connection = await amqp.connect(RABBITMQ_URL);
  connection.on('error', (err) => {
    logger.warn({ action: 'rabbitmq.connection.error', status: 'disconnected', error: err.message });
    channel = null;
    connection = null;
  });
  connection.on('close', () => {
    logger.warn({ action: 'rabbitmq.connection.closed', status: 'disconnected' });
    channel = null;
    connection = null;
  });

  const confirmChannel = await connection.createConfirmChannel();
  confirmChannel.on('error', (err) => {
    logger.warn({ action: 'rabbitmq.channel.error', status: 'closed', error: err.message });
    channel = null;
  });
  confirmChannel.on('close', () => {
    channel = null;
  });

  // Declare durable topology (idempotent). Ensuring queue exists here guarantees
  // messages published before resolution-consumer starts are safely persisted.
  await confirmChannel.assertExchange(DLX_EXCHANGE, 'direct', { durable: true });
  await confirmChannel.assertQueue(DLQ_QUEUE, { durable: true });
  await confirmChannel.bindQueue(DLQ_QUEUE, DLX_EXCHANGE, ROUTING_KEY);

  await confirmChannel.assertExchange(EXCHANGE, 'topic', { durable: true });
  await confirmChannel.assertQueue(QUEUE, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': DLX_EXCHANGE,
      'x-dead-letter-routing-key': ROUTING_KEY,
    },
  });
  await confirmChannel.bindQueue(QUEUE, EXCHANGE, ROUTING_KEY);

  channel = confirmChannel;
  logger.info({ action: 'rabbitmq.connected', status: 'ok', meta: { exchange: EXCHANGE, queue: QUEUE } });
  return channel;
}

function publishWithConfirm(ch, routingKey, payloadBuffer, options) {
  return new Promise((resolve, reject) => {
    ch.publish(EXCHANGE, routingKey, payloadBuffer, options, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function flushOutboxOnce() {
  if (isFlushing) return;
  isFlushing = true;

  try {
    const pending = await pool.query(
      `SELECT id, event_id, event_type, routing_key, payload, correlation_id
       FROM outbox_events
       WHERE status = 'PENDING'
       ORDER BY created_at ASC
       LIMIT 20`
    );

    if (pending.rows.length === 0) return;

    const ch = await ensureChannel();

    for (const row of pending.rows) {
      try {
        const buffer = Buffer.from(JSON.stringify(row.payload));
        await publishWithConfirm(ch, row.routing_key, buffer, {
          persistent: true,
          contentType: 'application/json',
          messageId: row.event_id,
          headers: {
            'x-correlation-id': row.correlation_id,
            'x-event-type': row.event_type,
          },
        });

        await pool.query(
          `UPDATE outbox_events
           SET status = 'PUBLISHED', published_at = NOW(), attempts = attempts + 1, last_error = NULL
           WHERE id = $1`,
          [row.id]
        );

        logger.info({
          correlationId: row.correlation_id,
          action: 'outbox.published',
          status: 'ok',
          meta: { eventId: row.event_id, eventType: row.event_type, complaintId: row.payload?.data?.complaintId },
        });
      } catch (err) {
        await pool.query(
          `UPDATE outbox_events
           SET attempts = attempts + 1, last_error = $2
           WHERE id = $1`,
          [row.id, err.message]
        );
        logger.warn({
          correlationId: row.correlation_id,
          action: 'outbox.publish.failed',
          status: 'retrying',
          error: err.message,
          meta: { eventId: row.event_id },
        });
        channel = null;
        break;
      }
    }
  } catch (err) {
    logger.warn({ action: 'outbox.relay.error', status: 'retrying', error: err.message });
    channel = null;
  } finally {
    isFlushing = false;
  }
}

function startOutboxRelay() {
  if (timer) return;
  flushOutboxOnce();
  timer = setInterval(flushOutboxOnce, POLL_INTERVAL_MS);
  logger.info({ action: 'outbox.relay.started', status: 'ok', meta: { pollIntervalMs: POLL_INTERVAL_MS } });
}

async function stopOutboxRelay() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  try {
    if (channel) await channel.close();
  } catch (_) {}
  try {
    if (connection) await connection.close();
  } catch (_) {}
  channel = null;
  connection = null;
}

module.exports = { startOutboxRelay, stopOutboxRelay, flushOutboxOnce };
