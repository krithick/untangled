"""Stand-in for kafka-python (same class names, method signatures and record fields as kafka-python 2.x),
backed by ../broker.py. Only for tests: see test/runs.test.js."""
import os
import sys
import time
from collections import namedtuple

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import broker  # noqa: E402

TopicPartition = namedtuple("TopicPartition", ["topic", "partition"])
ConsumerRecord = namedtuple("ConsumerRecord", ["topic", "partition", "leader_epoch", "offset", "timestamp", "timestamp_type",
                                               "key", "value", "headers", "checksum", "serialized_key_size",
                                               "serialized_value_size", "serialized_header_size"])


class _Future:
    def __init__(self, offset):
        self.offset = offset

    def get(self, timeout=None):
        return self.offset


class KafkaProducer:
    def __init__(self, **configs):
        self.config = configs

    def send(self, topic, value=None, key=None, headers=None, partition=None, timestamp_ms=None):
        return _Future(broker.append(topic, value, key, headers))

    def flush(self, timeout=None):
        pass

    def close(self, timeout=None):
        pass


class KafkaConsumer:
    def __init__(self, *topics, **configs):
        self.config = {"group_id": None, **configs}
        self._reader = broker.Reader(topics)

    def _record(self, m):
        return ConsumerRecord(m["topic"], 0, -1, m["offset"], m["ts"], 0, m["key"], m["value"], list(m["headers"]), None,
                              len(m["key"] or b""), len(m["value"] or b""), -1)

    def __iter__(self):
        return self

    def __next__(self):
        while True:
            m = self._reader.next_raw()
            if m:
                return self._record(m)
            time.sleep(0.02)

    def poll(self, timeout_ms=0, max_records=None, update_offsets=True):
        out = []
        while max_records is None or len(out) < max_records:
            m = self._reader.next_raw()
            if not m:
                break
            out.append(self._record(m))
        return {TopicPartition(out[0].topic, 0): out} if out else {}

    def close(self, autocommit=True):
        pass
