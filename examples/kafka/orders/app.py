"""Orders service (FastAPI). POST /orders publishes an "order-placed" message to Kafka with aiokafka.
See examples/kafka/README.md."""
import itertools
import json
import os
from contextlib import asynccontextmanager

from aiokafka import AIOKafkaProducer
from fastapi import FastAPI

BOOTSTRAP = os.environ.get("KAFKA_BOOTSTRAP", "localhost:9092")
TOPIC = "order-events"
producer = None
ids = itertools.count(1)


@asynccontextmanager
async def lifespan(app):
    global producer
    producer = AIOKafkaProducer(bootstrap_servers=BOOTSTRAP)
    await producer.start()
    yield
    await producer.stop()


app = FastAPI(lifespan=lifespan)


class OrderService:
    async def place(self, item, qty):
        order = {"id": next(ids), "item": item, "qty": qty}
        await self.publish(order)
        return order

    async def publish(self, order):
        await producer.send_and_wait(TOPIC, json.dumps(order).encode(), key=str(order["id"]).encode())


@app.post("/orders")
async def create_order(item: str = "tea", qty: int = 1):
    return await OrderService().place(item, qty)
