"""An arq function, run by `arq tasks_arq.WorkerSettings --burst` (test/runs.test.js)."""
import os

from arq.connections import RedisSettings

REDIS = RedisSettings.from_dsn(os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0"))
QUEUE = "arq:images" + os.environ.get("QUEUE_SUFFIX", "")


async def resize(ctx, image_id, width=100):
    if width <= 0:
        raise ValueError("width must be positive")
    return "%d@%dpx" % (image_id, width)


class WorkerSettings:
    functions = [resize]
    redis_settings = REDIS
    queue_name = QUEUE
