"""Stand-in for confluent-kafka (same class names and methods as confluent-kafka 2.x), backed by ../broker.py.
Only for tests: see test/runs.test.js. The real Producer and Consumer are C types; these are Python classes,
but the recorder treats both the same way (it subclasses them)."""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import broker  # noqa: E402


class Message:
    def __init__(self, m):
        self._m = m

    def topic(self):
        return self._m["topic"]

    def partition(self):
        return 0

    def offset(self):
        return self._m["offset"]

    def key(self):
        return self._m["key"]

    def value(self):
        return self._m["value"]

    def headers(self):
        return list(self._m["headers"]) or None

    def error(self):
        return None


class Producer:
    def __init__(self, config=None, **kwargs):
        self._queued = 0

    def produce(self, topic, value=None, key=None, partition=-1, on_delivery=None, timestamp=0, headers=None):
        broker.append(topic, value, key, headers)

    def poll(self, timeout=None):
        return 0

    def flush(self, timeout=None):
        return 0

    def __len__(self):
        return 0


class Consumer:
    def __init__(self, config=None, **kwargs):
        self._reader = None

    def subscribe(self, topics, **kwargs):
        self._reader = broker.Reader(topics)

    def poll(self, timeout=None):
        end = time.time() + (timeout if timeout is not None else 1.0)
        while True:
            m = self._reader.next_raw() if self._reader else None
            if m:
                return Message(m)
            if time.time() >= end:
                return None
            time.sleep(0.02)

    def consume(self, num_messages=1, timeout=-1):
        out = []
        while len(out) < num_messages:
            m = self._reader.next_raw() if self._reader else None
            if not m:
                break
            out.append(Message(m))
        return out

    def close(self):
        pass
