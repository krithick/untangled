"""Sends the example shop's Celery tasks (examples/compose/app/tasks.py) the way its API does, without FastAPI or
Redis: CELERY_BROKER_URL=filesystem:// makes a folder the queue. Used by test/runs.test.js."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "examples", "compose", "app"))
from tasks import reserve_stock, send_receipt  # noqa: E402


def place(order_id, item, qty):
    reserve_stock.delay(order_id, item, qty)
    send_receipt.delay(order_id, "sam@example.com")


place(1001, "tea", 2)
place(1002, "mug", 5)
