import json
import os
import signal
import sys
import time
from datetime import datetime, timezone

import pika
from pymongo.errors import DuplicateKeyError, PyMongoError

import logger
from db import get_db, init_db

RABBITMQ_URL = os.getenv("RABBITMQ_URL", "amqp://campuscare:campuscare_rmq_pass@rabbitmq:5672/")
EXCHANGE = os.getenv("RABBITMQ_EXCHANGE", "campuscare.events")
QUEUE = os.getenv("RABBITMQ_QUEUE", "resolution.complaint.created")
ROUTING_KEY = os.getenv("RABBITMQ_ROUTING_KEY", "complaint.created")
DLX_EXCHANGE = f"{EXCHANGE}.dlx"
DLQ_QUEUE = f"{QUEUE}.dlq"

should_stop = False


def _handle_stop(signum, _frame):
    global should_stop
    should_stop = True
    logger.info("consumer.shutdown", status="stopping", meta={"signal": signum})


def _parse_iso(ts_str):
    if not ts_str:
        return datetime.now(timezone.utc)
    return datetime.fromisoformat(str(ts_str).replace("Z", "+00:00")).astimezone(timezone.utc)


def process_event(body, headers):
    payload = json.loads(body.decode("utf-8"))
    event_id = payload.get("eventId")
    event_type = payload.get("eventType")
    correlation_id = payload.get("correlationId") or (headers or {}).get("x-correlation-id")
    data = payload.get("data") or {}
    complaint_id = data.get("complaintId")

    if not event_id or event_type != "complaint.created" or not complaint_id:
        raise ValueError("Invalid event payload: missing eventId, eventType, or complaintId")

    db = get_db()
    processed_col = db["processed_events"]
    histories_col = db["complaint_histories"]

    # Step 1: Save history FIRST (idempotent via unique partial index on
    # (complaintId, eventType='COMPLAINT_CREATED')).
    # If the process crashes after saving history and before marking processed_events,
    # redelivery hits DuplicateKeyError here, preserves history, and proceeds to Step 2.
    title = data.get("title", "")
    doc = {
        "complaintId": complaint_id,
        "studentId": data.get("studentId"),
        "eventType": "COMPLAINT_CREATED",
        "previousStatus": None,
        "newStatus": "diajukan",
        "note": f"Pengaduan berhasil diajukan: {title}." if title else "Pengaduan berhasil diajukan.",
        "actorId": data.get("studentId") or "system",
        "actorName": data.get("studentName") or "Mahasiswa",
        "actorRole": "mahasiswa",
        "eventId": event_id,
        "correlationId": correlation_id,
        "createdAt": _parse_iso(data.get("createdAt") or payload.get("occurredAt")),
    }
    history_created = False
    try:
        histories_col.insert_one(doc)
        history_created = True
    except DuplicateKeyError:
        logger.info(
            "consumer.history.duplicate",
            correlation_id=correlation_id,
            status="exists",
            meta={"eventId": event_id, "complaintId": complaint_id},
        )

    # Step 2: Mark event in processed_events ONLY AFTER history is safely persisted.
    try:
        processed_col.insert_one(
            {
                "eventId": event_id,
                "eventType": event_type,
                "complaintId": complaint_id,
                "processedAt": datetime.now(timezone.utc),
            }
        )
    except DuplicateKeyError:
        logger.info(
            "consumer.event.duplicate",
            correlation_id=correlation_id,
            status="skipped",
            meta={"eventId": event_id, "complaintId": complaint_id},
        )
        return

    if history_created:
        logger.info(
            "consumer.event.processed",
            correlation_id=correlation_id,
            status="ok",
            meta={"eventId": event_id, "eventType": event_type, "complaintId": complaint_id},
        )
    else:
        logger.info(
            "consumer.event.reconciled",
            correlation_id=correlation_id,
            status="ok",
            meta={"eventId": event_id, "eventType": event_type, "complaintId": complaint_id},
        )


def on_message(ch, method, properties, body):
    headers = properties.headers if properties and properties.headers else {}
    correlation_id = headers.get("x-correlation-id")
    try:
        process_event(body, headers)
        ch.basic_ack(delivery_tag=method.delivery_tag)
    except (ValueError, json.JSONDecodeError) as exc:
        # Permanently invalid message -> reject without requeue (routed to DLQ)
        logger.error(
            "consumer.event.invalid",
            correlation_id=correlation_id,
            status="dlq",
            error=exc,
        )
        ch.basic_nack(delivery_tag=method.delivery_tag, requeue=False)
    except Exception as exc:
        # Transient error (e.g. DB down) -> requeue so event is never lost
        logger.warn(
            "consumer.event.requeue",
            correlation_id=correlation_id,
            status="retrying",
            error=exc,
        )
        time.sleep(1.5)
        ch.basic_nack(delivery_tag=method.delivery_tag, requeue=True)


def run():
    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    init_db(seed=False)

    while not should_stop:
        connection = None
        try:
            params = pika.URLParameters(RABBITMQ_URL)
            params.heartbeat = 30
            connection = pika.BlockingConnection(params)
            channel = connection.channel()

            # Ensure durable topology matches complaint-service outboxRelay
            channel.exchange_declare(exchange=DLX_EXCHANGE, exchange_type="direct", durable=True)
            channel.queue_declare(queue=DLQ_QUEUE, durable=True)
            channel.queue_bind(queue=DLQ_QUEUE, exchange=DLX_EXCHANGE, routing_key=ROUTING_KEY)

            channel.exchange_declare(exchange=EXCHANGE, exchange_type="topic", durable=True)
            channel.queue_declare(
                queue=QUEUE,
                durable=True,
                arguments={
                    "x-dead-letter-exchange": DLX_EXCHANGE,
                    "x-dead-letter-routing-key": ROUTING_KEY,
                },
            )
            channel.queue_bind(queue=QUEUE, exchange=EXCHANGE, routing_key=ROUTING_KEY)

            channel.basic_qos(prefetch_count=1)
            channel.basic_consume(queue=QUEUE, on_message_callback=on_message, auto_ack=False)

            logger.info("consumer.started", status="ok", meta={"queue": QUEUE, "exchange": EXCHANGE})

            while not should_stop:
                connection.process_data_events(time_limit=1)
        except pika.exceptions.AMQPError as exc:
            logger.warn("consumer.connection.retry", status="disconnected", error=exc)
            time.sleep(3)
        except Exception as exc:
            logger.error("consumer.unexpected_error", status="retrying", error=exc)
            time.sleep(3)
        finally:
            try:
                if connection and connection.is_open:
                    connection.close()
            except Exception:
                pass


if __name__ == "__main__":
    run()
    sys.exit(0)
