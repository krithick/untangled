"""Notifications worker: consumes the same "order-placed" messages, in its own consumer group, with
confluent-kafka, and emails the customer."""
import json
import os

from confluent_kafka import Consumer

BOOTSTRAP = os.environ.get("KAFKA_BOOTSTRAP", "localhost:9092")


class Mailer:
    def send(self, to, text):
        return {"to": to, "text": text}


def notify(order):
    return Mailer().send("customer-%d@example.com" % order["id"], "Order %d is confirmed" % order["id"])


def main():
    consumer = Consumer({"bootstrap.servers": BOOTSTRAP, "group.id": "notifications", "auto.offset.reset": "earliest"})
    consumer.subscribe(["order-events"])
    print("notifications is listening", flush=True)
    try:
        while True:
            msg = consumer.poll(1.0)
            if msg is None or msg.error():
                continue
            notify(json.loads(msg.value()))
    finally:
        consumer.close()


if __name__ == "__main__":
    main()
