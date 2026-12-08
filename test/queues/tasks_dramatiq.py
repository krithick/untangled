"""A Dramatiq actor on Redis, run by `dramatiq tasks_dramatiq` (test/runs.test.js)."""
import os

import dramatiq
from dramatiq.brokers.redis import RedisBroker

dramatiq.set_broker(RedisBroker(url=os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")))
QUEUE = "emails" + os.environ.get("QUEUE_SUFFIX", "")


class Bounced(Exception):
    pass


@dramatiq.actor(queue_name=QUEUE, max_retries=0)
def send_receipt(order_id, email):
    if not email:
        raise Bounced("no address for order %s" % order_id)
    return "sent"
