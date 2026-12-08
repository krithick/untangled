"""Consumes what send.py sent: python consume.py SYSTEM (pika, aio_pika, nats or sqs). Prints "ready" once it
listens, and exits once it has processed what the test sends. Used by test/runs.test.js."""
import asyncio
import json
import os
import sys

from send import AMQP, NATS, SQS, SUFFIX, declare_rabbit


class Audit:
    def __init__(self):
        self.seen = []

    def record(self, body):
        self.seen.append(json.loads(body))
        return len(self.seen)


def charge(order):
    if order["id"] == 2:
        raise RuntimeError("card declined for order 2")
    return order["id"]


def pika():
    import pika
    connection = pika.BlockingConnection(pika.URLParameters(AMQP))
    channel = connection.channel()
    declare_rabbit(channel, SUFFIX)
    done = []

    def on_order(ch, method, properties, body):
        done.append(method.delivery_tag)
        ch.basic_ack(method.delivery_tag)
        if len(done) == 2:
            ch.stop_consuming()
        charge(json.loads(body))

    print("ready", flush=True)
    channel.basic_consume(queue="orders" + SUFFIX, on_message_callback=on_order)
    try:
        channel.start_consuming()
    except RuntimeError:
        pass  # the declined card: the second message ends the loop
    audit = Audit()
    for method, properties, body in channel.consume("audit" + SUFFIX, inactivity_timeout=10):
        if method is None:
            break
        channel.basic_ack(method.delivery_tag)
        if audit.record(body) == 2:
            break
    channel.cancel()
    connection.close()


async def aio_pika():
    import aio_pika
    connection = await aio_pika.connect(AMQP)
    channel = await connection.channel()
    orders = await channel.declare_queue("orders" + SUFFIX)
    audit_queue = await channel.declare_queue("audit" + SUFFIX)
    done = asyncio.Event()
    count = []

    async def on_order(message):
        async with message.process(ignore_processed=True):
            count.append(1)
            if len(count) == 2:
                done.set()
            charge(json.loads(message.body))

    print("ready", flush=True)
    await orders.consume(on_order)
    await asyncio.wait_for(done.wait(), 20)
    audit = Audit()
    async with audit_queue.iterator() as messages:
        async for message in messages:
            await message.ack()
            if audit.record(message.body) == 2:
                break
    await connection.close()


async def nats():
    import nats
    nc = await nats.connect(NATS)
    orders, finished = [], asyncio.Event()

    async def on_order(msg):
        orders.append(msg)
        if len(orders) == 2:
            finished.set()
        charge(json.loads(msg.data))

    async def on_check(msg):
        await msg.respond(b'{"in_stock": true}')

    await nc.subscribe("orders.created" + SUFFIX, queue="billing", cb=on_order)
    await nc.subscribe("inventory.check" + SUFFIX, cb=on_check)
    audit = await nc.subscribe("audit.logged" + SUFFIX)
    await nc.flush()
    print("ready", flush=True)
    async for msg in audit.messages:
        Audit().seen.append(msg.data.decode())
        break
    await asyncio.wait_for(finished.wait(), 20)
    await asyncio.sleep(0.5)  # the request's reply
    await nc.drain()


def sqs():
    import boto3
    client = boto3.client("sqs", endpoint_url=SQS, region_name="us-east-1", aws_access_key_id="test", aws_secret_access_key="test")
    url = client.create_queue(QueueName="orders" + SUFFIX)["QueueUrl"]
    print("ready", flush=True)
    seen = 0
    while seen < 4:
        got = client.receive_message(QueueUrl=url, MaxNumberOfMessages=2, WaitTimeSeconds=2).get("Messages", [])
        for m in got:
            seen += 1
            client.delete_message(QueueUrl=url, ReceiptHandle=m["ReceiptHandle"])
            try:
                charge(json.loads(m["Body"]))
            except RuntimeError:
                pass
    client.receive_message(QueueUrl=url, WaitTimeSeconds=0)  # ends the last batch's recording


def pika_threadsafe():
    """pika 1.5's thread-safe Connection: callbacks run on the channel's worker thread."""
    import threading
    import pika
    connection = pika.Connection(pika.URLParameters(AMQP))
    channel = connection.channel()
    declare_rabbit(channel, SUFFIX)
    done = threading.Event()
    count = []

    def on_order(ch, method, properties, body):
        ch.basic_ack(method.delivery_tag)
        count.append(1)
        if len(count) == 2:
            done.set()
        charge(json.loads(body))

    print("ready", flush=True)
    channel.basic_consume(queue="orders" + SUFFIX, on_message_callback=on_order)
    done.wait(20)
    audit = Audit()
    while len(audit.seen) < 2:
        method, properties, body = channel.basic_get("audit" + SUFFIX, auto_ack=True)
        if method is not None:
            audit.record(body)
    channel.basic_get("audit" + SUFFIX, auto_ack=True)  # ends the last message's recording
    connection.close()


async def aiobotocore():
    from aiobotocore.session import get_session
    async with get_session().create_client("sqs", endpoint_url=SQS, region_name="us-east-1", aws_access_key_id="test",
                                           aws_secret_access_key="test") as client:
        url = (await client.create_queue(QueueName="orders" + SUFFIX))["QueueUrl"]
        print("ready", flush=True)
        seen = 0
        while seen < 2:
            got = (await client.receive_message(QueueUrl=url, MaxNumberOfMessages=1, WaitTimeSeconds=2)).get("Messages", [])
            for m in got:
                seen += 1
                await client.delete_message(QueueUrl=url, ReceiptHandle=m["ReceiptHandle"])
                try:
                    charge(json.loads(m["Body"]))
                except RuntimeError:
                    pass
        await client.receive_message(QueueUrl=url, WaitTimeSeconds=0)


if __name__ == "__main__":
    result = globals()[sys.argv[1]]()
    if asyncio.iscoroutine(result):
        asyncio.run(result)
