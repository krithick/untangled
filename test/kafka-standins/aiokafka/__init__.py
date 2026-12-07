"""Stand-in for aiokafka (same class names, method signatures and record fields as aiokafka 0.12), backed by
../broker.py. Only for tests: see test/runs.test.js."""
import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import broker  # noqa: E402

from . import structs  # noqa: E402
from .structs import ConsumerRecord, RecordMetadata  # noqa: E402


class AIOKafkaProducer:
    def __init__(self, *, bootstrap_servers="localhost", **config):
        self.config = config

    async def start(self):
        pass

    async def stop(self):
        pass

    async def send(self, topic, value=None, key=None, partition=None, timestamp_ms=None, headers=None):
        offset = broker.append(topic, value, key, headers)
        fut = asyncio.get_running_loop().create_future()
        fut.set_result(RecordMetadata(topic, 0, offset))
        return fut

    async def send_and_wait(self, topic, value=None, key=None, partition=None, timestamp_ms=None, headers=None):
        return await (await self.send(topic, value, key, partition, timestamp_ms, headers))


class AIOKafkaConsumer:
    def __init__(self, *topics, bootstrap_servers="localhost", group_id=None, **config):
        self._group_id, self._reader = group_id, broker.Reader(topics)

    async def start(self):
        pass

    async def stop(self):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.getone()

    async def getone(self, *partitions):
        while True:
            m = self._reader.next_raw()
            if m:
                return ConsumerRecord(m["topic"], 0, m["offset"], m["ts"], 0, m["key"], m["value"], None,
                                      len(m["key"] or b""), len(m["value"] or b""), tuple(m["headers"]))
            await asyncio.sleep(0.02)

    async def getmany(self, *partitions, timeout_ms=0, max_records=None):
        out = []
        while max_records is None or len(out) < max_records:
            m = self._reader.next_raw()
            if not m:
                break
            out.append(ConsumerRecord(m["topic"], 0, m["offset"], m["ts"], 0, m["key"], m["value"], None,
                                      len(m["key"] or b""), len(m["value"] or b""), tuple(m["headers"])))
        return {structs.TopicPartition(out[0].topic, 0): out} if out else {}
