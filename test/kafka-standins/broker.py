"""A file-backed stand-in for a Kafka broker, shared by the stand-in client libraries in this folder.
The tests put this folder first on PYTHONPATH, so `import aiokafka`, `import kafka` and `import confluent_kafka`
load these instead of the real clients. Messages (with their headers) go into a JSON-lines file named by
UNTANGLE_TEST_BROKER, so a producer and its consumers can be separate processes, as with real Kafka.
Each consumer group reads every message from the start, keeping its own offset."""
import base64
import contextlib
import json
import os
import time

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None


def _path():
    return os.environ["UNTANGLE_TEST_BROKER"]


def _enc(b):
    if b is None:
        return None
    return base64.b64encode(b if isinstance(b, (bytes, bytearray)) else str(b).encode()).decode()


def _dec(s):
    return None if s is None else base64.b64decode(s)


def append(topic, value, key, headers):
    """Writes one message; returns its offset."""
    pairs = list(headers.items()) if isinstance(headers, dict) else list(headers or [])
    with open(_path(), "a+") as f, _locked(f):
        f.seek(0)
        offset = sum(1 for line in f if json.loads(line)["topic"] == topic)
        f.write(json.dumps({"topic": topic, "offset": offset, "value": _enc(value), "key": _enc(key),
                            "headers": [[k, _enc(v)] for k, v in pairs], "ts": int(time.time() * 1000)}) + "\n")
        f.flush()
    return offset


@contextlib.contextmanager
def _locked(f):
    """One writer at a time: flock, or on Windows (no fcntl, and its byte locks would stop readers too) a lock file."""
    if fcntl is not None:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)
        return
    lock = _path() + ".lock"
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL)
            break
        except FileExistsError:
            time.sleep(0.005)
    try:
        yield
    finally:
        os.close(fd)
        os.remove(lock)


class Reader:
    """One consumer's position: the messages of its topics it hasn't seen yet."""

    def __init__(self, topics):
        self.topics, self.seen = set(topics), 0

    def next_raw(self):
        try:
            with open(_path()) as f:
                lines = [json.loads(line) for line in f if line.strip()]
        except FileNotFoundError:
            return None
        mine = [m for m in lines if m["topic"] in self.topics]
        if self.seen < len(mine):
            m = mine[self.seen]
            self.seen += 1
            return {"topic": m["topic"], "offset": m["offset"], "value": _dec(m["value"]), "key": _dec(m["key"]),
                    "headers": [(k, _dec(v)) for k, v in m["headers"]], "ts": m["ts"]}
        return None
