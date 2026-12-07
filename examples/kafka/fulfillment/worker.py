"""Fulfillment worker: consumes "order-placed" messages with aiokafka, reserves stock and books a courier."""
import asyncio
import json
import os

from aiokafka import AIOKafkaConsumer

BOOTSTRAP = os.environ.get("KAFKA_BOOTSTRAP", "localhost:9092")


class Warehouse:
    async def reserve(self, item, qty):
        await asyncio.sleep(0.005)  # a database call, say
        return "shelf-%s-%d" % (item, qty)


class Courier:
    async def book(self, order_id, shelf):
        return {"order": order_id, "pickup": shelf}


async def handle(order):
    shelf = await Warehouse().reserve(order["item"], order["qty"])
    return await Courier().book(order["id"], shelf)


async def main():
    consumer = AIOKafkaConsumer("order-events", bootstrap_servers=BOOTSTRAP, group_id="fulfillment", auto_offset_reset="earliest")
    await consumer.start()
    print("fulfillment is listening", flush=True)
    try:
        async for msg in consumer:
            await handle(json.loads(msg.value))
    finally:
        await consumer.stop()


if __name__ == "__main__":
    asyncio.run(main())
