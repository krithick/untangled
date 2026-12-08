"""Consumes what send.py sent: python consume.py SYSTEM (pika, aio_pika, nats, jetstream, redis_streams, pubsub or sqs). Prints "ready" once it
listens, and exits once it has processed what the test sends. Used by test/runs.test.js."""
import asyncio
import json
import os
import sys
import threading

from send import AMQP, NATS, PUBSUB_PROJECT, REDIS, SERVICEBUS, SQS, SUFFIX, declare_rabbit, stream_name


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


async def jetstream():
    """A JetStream pull consumer: each fetch's batch is processed until the next fetch."""
    import nats
    from nats.errors import TimeoutError as NatsTimeout
    nc = await nats.connect(NATS)
    js = nc.jetstream()
    await js.add_stream(name=stream_name(), subjects=["shipments" + SUFFIX + ".>"])
    pull = await js.pull_subscribe("shipments" + SUFFIX + ".>", durable="shipper")
    print("ready", flush=True)
    seen = 0
    while seen < 3:
        try:
            msgs = await pull.fetch(2, timeout=2)
        except NatsTimeout:
            continue
        for m in msgs:
            seen += 1
            await m.ack()
            try:
                charge(json.loads(m.data))
            except RuntimeError:
                pass
    try:
        await pull.fetch(1, timeout=0.2)  # ends the last batch's recording
    except NatsTimeout:
        pass
    await js.delete_stream(stream_name())
    await nc.close()  # (drain waits for the pull subscription until it times out, recorded or not)


async def redis_streams():
    """A consumer group reading a Redis stream with XREADGROUP (redis.asyncio), one entry at a time."""
    from redis.asyncio import Redis
    r = Redis.from_url(REDIS)
    stream = "orders" + SUFFIX
    await r.xgroup_create(stream, "billing", id="0", mkstream=True)
    print("ready", flush=True)
    seen = 0
    while seen < 2:
        for _, entries in await r.xreadgroup("billing", "worker-1", {stream: ">"}, count=1, block=2000) or []:
            for entry_id, fields in entries:
                seen += 1
                await r.xack(stream, "billing", entry_id)
                try:
                    charge({"id": int(fields[b"id"])})
                except RuntimeError:
                    pass
    await r.xreadgroup("billing", "worker-1", {stream: ">"}, count=1, block=100)  # ends the last entry's recording
    await r.delete(stream)
    await r.aclose()


def pubsub():
    """Two subscriptions to the orders topic: billing's streaming pull calls back for each message; audit is pulled."""
    from google.api_core.exceptions import DeadlineExceeded
    from google.cloud import pubsub_v1
    publisher, subscriber = pubsub_v1.PublisherClient(), pubsub_v1.SubscriberClient()
    topic = publisher.topic_path(PUBSUB_PROJECT, "orders" + SUFFIX)
    billing = subscriber.subscription_path(PUBSUB_PROJECT, "billing" + SUFFIX)
    audit = subscriber.subscription_path(PUBSUB_PROJECT, "audit" + SUFFIX)
    publisher.create_topic(name=topic)
    for name in (billing, audit):
        subscriber.create_subscription(name=name, topic=topic)
    orders, finished = [], threading.Event()

    def on_order(message):
        message.ack()
        orders.append(message)
        try:
            charge(json.loads(message.data))
        finally:
            if len(orders) == 2:
                finished.set()
    streaming = subscriber.subscribe(billing, on_order)
    print("ready", flush=True)
    seen = 0
    while seen < 2:
        try:
            got = subscriber.pull(subscription=audit, max_messages=2, timeout=5).received_messages
        except DeadlineExceeded:
            continue
        for m in got:
            seen += 1
            Audit().record(m.message.data)
        if got:
            subscriber.acknowledge(subscription=audit, ack_ids=[m.ack_id for m in got])
    subscriber.pull(subscription=audit, max_messages=1, return_immediately=True, timeout=5)  # ends the last batch's recording
    finished.wait(20)
    streaming.cancel()
    for name in (billing, audit):
        subscriber.delete_subscription(subscription=name)
    publisher.delete_topic(topic=topic)


def servicebus():
    """The shipments queue, received in batches; the orders topic's billing subscription, iterated (asyncio). Messages
    left from another run are completed and passed over."""
    from azure.servicebus import ServiceBusClient
    from azure.servicebus.aio import ServiceBusClient as AsyncServiceBusClient

    def ours(message):
        text = lambda v: v.decode() if isinstance(v, bytes) else v
        return {text(k): text(v) for k, v in (message.application_properties or {}).items()}.get("run") == SUFFIX

    with ServiceBusClient.from_connection_string(SERVICEBUS) as client, client.get_queue_receiver("shipments") as receiver:
        for stale in receiver.receive_messages(max_message_count=50, max_wait_time=1):
            receiver.complete_message(stale)

        async def billing():
            async with AsyncServiceBusClient.from_connection_string(SERVICEBUS) as aclient, \
                    aclient.get_subscription_receiver("orders", "billing", max_wait_time=15) as subscription:
                seen = 0
                async for message in subscription:
                    await subscription.complete_message(message)
                    if ours(message):
                        seen += 1
                        charge(json.loads(str(message)))
                    if seen == 2:
                        break
        topic = threading.Thread(target=asyncio.run, args=(billing(),))
        topic.start()
        print("ready", flush=True)
        seen = 0
        while seen < 3:
            for message in receiver.receive_messages(max_message_count=2, max_wait_time=5):
                receiver.complete_message(message)
                if ours(message):
                    seen += 1
                    try:
                        charge(json.loads(str(message)))
                    except RuntimeError:
                        pass
        topic.join(30)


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
