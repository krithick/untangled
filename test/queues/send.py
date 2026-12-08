"""Sends tasks and messages to each task queue and broker the recorder follows: python send.py SYSTEM, for rq,
dramatiq, arq, pika, aio_pika, nats, jetstream, redis_streams, pubsub, servicebus or sqs. Queue names end with $QUEUE_SUFFIX, so runs don't share them. Used by
test/runs.test.js, with the brokers on their usual local ports (Redis, RabbitMQ, NATS; moto_server as SQS)."""
import asyncio
import json
import os
import sys

SUFFIX = os.environ.get("QUEUE_SUFFIX", "")
REDIS = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")
AMQP = os.environ.get("AMQP_URL", "amqp://guest:guest@127.0.0.1:5672/")
NATS = os.environ.get("NATS_URL", "nats://127.0.0.1:4222")
SQS = os.environ.get("SQS_URL", "http://127.0.0.1:5055")
PUBSUB_PROJECT = "untangle-test"  # on the Pub/Sub emulator, at $PUBSUB_EMULATOR_HOST
# The Service Bus emulator (its AMQP port moved off RabbitMQ's), with a shipments queue and an orders topic that has a
# billing subscription (test/queues/servicebus.json)
SERVICEBUS = os.environ.get("SERVICEBUS_CONNECTION", "Endpoint=sb://127.0.0.1:5673;SharedAccessKeyName=RootManageSharedAccessKey;"
                            "SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;")


def rq():
    from redis import Redis
    from rq import Queue
    import tasks_rq
    queue = Queue("billing" + SUFFIX, connection=Redis.from_url(REDIS))

    def place(order_id, amount):
        queue.enqueue(tasks_rq.charge, order_id, amount=amount, card_token="tok_4242")
    place(1001, 25)
    place(1002, 0)


def dramatiq():
    import tasks_dramatiq

    def place(order_id, email):
        tasks_dramatiq.send_receipt.send(order_id, email)
    place(1001, "sam@example.com")
    place(1002, "")


async def arq():
    from arq import create_pool
    import tasks_arq
    pool = await create_pool(tasks_arq.REDIS, default_queue_name=tasks_arq.QUEUE)

    async def place(image_id, width):
        await pool.enqueue_job("resize", image_id, width=width)
    await place(7, 300)
    await place(8, 0)
    await pool.aclose()


def declare_rabbit(channel, suffix):
    """orders: a queue, sent to through the default exchange; events: a fanout exchange, routed to audit."""
    channel.queue_declare(queue="orders" + suffix)
    channel.exchange_declare(exchange="events" + suffix, exchange_type="fanout")
    channel.queue_declare(queue="audit" + suffix)
    channel.queue_bind(queue="audit" + suffix, exchange="events" + suffix)


def pika():
    import pika
    connection = pika.BlockingConnection(pika.URLParameters(AMQP))
    channel = connection.channel()
    declare_rabbit(channel, SUFFIX)

    def place(order_id):
        body = json.dumps({"id": order_id, "item": "tea"})
        channel.basic_publish(exchange="", routing_key="orders" + SUFFIX, body=body,
                              properties=pika.BasicProperties(content_type="application/json", headers={"source": "shop"}))
        channel.basic_publish(exchange="events" + SUFFIX, routing_key="order.placed", body=body)
    place(1)
    place(2)
    connection.close()


def pika_threadsafe():
    import pika
    connection = pika.Connection(pika.URLParameters(AMQP))
    channel = connection.channel()
    declare_rabbit(channel, SUFFIX)

    def place(order_id):
        body = json.dumps({"id": order_id, "item": "tea"})
        channel.basic_publish(exchange="", routing_key="orders" + SUFFIX, body=body,
                              properties=pika.BasicProperties(content_type="application/json", headers={"source": "shop"}))
        channel.basic_publish(exchange="events" + SUFFIX, routing_key="order.placed", body=body)
    place(1)
    place(2)
    connection.close()


async def aio_pika():
    import aio_pika
    connection = await aio_pika.connect(AMQP)
    channel = await connection.channel()
    await channel.declare_queue("orders" + SUFFIX)
    events = await channel.declare_exchange("events" + SUFFIX, aio_pika.ExchangeType.FANOUT)
    audit = await channel.declare_queue("audit" + SUFFIX)
    await audit.bind(events)

    async def place(order_id):
        body = json.dumps({"id": order_id, "item": "tea"}).encode()
        await channel.default_exchange.publish(aio_pika.Message(body, headers={"source": "shop"}), routing_key="orders" + SUFFIX)
        await events.publish(aio_pika.Message(body), routing_key="order.placed")
    await place(1)
    await place(2)
    await connection.close()


async def nats():
    import nats
    nc = await nats.connect(NATS)

    async def place(order_id):
        await nc.publish("orders.created" + SUFFIX, json.dumps({"id": order_id}).encode(), headers={"source": "shop"})
    await place(1)
    await place(2)
    await nc.publish("audit.logged" + SUFFIX, b"order 2 placed")
    answer = await nc.request("inventory.check" + SUFFIX, b'{"item": "tea"}', timeout=5)
    print("inventory:", answer.data.decode())
    await nc.drain()


def stream_name():
    """The JetStream stream the shipments go to (letters, digits and _ only)."""
    return "SHIPMENTS" + SUFFIX.replace("-", "_")


async def jetstream():
    import nats
    nc = await nats.connect(NATS)
    js = nc.jetstream()
    await js.add_stream(name=stream_name(), subjects=["shipments" + SUFFIX + ".>"])
    for order_id in (1, 2, 3):
        await js.publish("shipments" + SUFFIX + ".created", json.dumps({"id": order_id}).encode())
    await nc.drain()


def redis_streams():
    from redis import Redis
    from redis.asyncio import Redis as AsyncRedis
    Redis.from_url(REDIS).xadd("orders" + SUFFIX, {"id": 1, "card_token": "tok_4242"})

    async def place():
        client = AsyncRedis.from_url(REDIS)
        await client.xadd("orders" + SUFFIX, {"id": 2, "card_token": "tok_4242"})
        await client.aclose()
    asyncio.run(place())


def pubsub():
    from google.cloud import pubsub_v1
    publisher = pubsub_v1.PublisherClient()
    topic = publisher.topic_path(PUBSUB_PROJECT, "orders" + SUFFIX)
    sent = [publisher.publish(topic, json.dumps({"id": order_id}).encode(), source="shop") for order_id in (1, 2)]
    for future in sent:
        future.result(timeout=20)


def servicebus():
    """shipments: a queue, sent a message and then a batch of two; orders: a topic, sent a list of two (asyncio). Each
    is marked with this run, as the emulator's queues are the same each time."""
    from azure.servicebus import ServiceBusClient, ServiceBusMessage
    from azure.servicebus.aio import ServiceBusClient as AsyncServiceBusClient

    def message(order_id):
        return ServiceBusMessage(json.dumps({"id": order_id}), application_properties={"run": SUFFIX})
    with ServiceBusClient.from_connection_string(SERVICEBUS) as client, client.get_queue_sender("shipments") as sender:
        sender.send_messages(message(1))
        batch = sender.create_message_batch()
        for order_id in (2, 3):
            batch.add_message(message(order_id))
        sender.send_messages(batch)

    async def place():
        async with AsyncServiceBusClient.from_connection_string(SERVICEBUS) as client, client.get_topic_sender("orders") as sender:
            await sender.send_messages([message(4), message(5)])
    asyncio.run(place())


def sqs():
    import boto3
    client = boto3.client("sqs", endpoint_url=SQS, region_name="us-east-1", aws_access_key_id="test", aws_secret_access_key="test")
    url = client.create_queue(QueueName="orders" + SUFFIX)["QueueUrl"]

    def place(order_id):
        client.send_message(QueueUrl=url, MessageBody=json.dumps({"id": order_id}),
                            MessageAttributes={"source": {"DataType": "String", "StringValue": "shop"}})
    place(1)
    place(2)
    client.send_message_batch(QueueUrl=url, Entries=[{"Id": str(i), "MessageBody": json.dumps({"id": i})} for i in (3, 4)])


async def aiobotocore():
    from aiobotocore.session import get_session
    async with get_session().create_client("sqs", endpoint_url=SQS, region_name="us-east-1", aws_access_key_id="test",
                                           aws_secret_access_key="test") as client:
        url = (await client.create_queue(QueueName="orders" + SUFFIX))["QueueUrl"]

        async def place(order_id):
            await client.send_message(QueueUrl=url, MessageBody=json.dumps({"id": order_id}))
        await place(1)
        await place(2)


if __name__ == "__main__":
    fn = globals()[sys.argv[1]]
    result = fn()
    if asyncio.iscoroutine(result):
        asyncio.run(result)
