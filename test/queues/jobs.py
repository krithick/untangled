"""Background work outside any request: APScheduler jobs (a sync one, run in a thread pool; an async one, on the
event loop; one that fails), and functions this program's own loop calls, recorded with --entry. Used by
test/queues.test.js:

  flowtrace.py --requests --runs DIR --entry process_batch --entry jobs:poll_feed jobs.py
"""
import asyncio
from datetime import datetime, timedelta


class Inventory:
    def __init__(self):
        self.counts = {"tea": 3}

    def snapshot(self):
        return dict(self.counts)


inventory = Inventory()


def sync_inventory():
    process_batch([5])  # an --entry function called inside a job: part of the job's recording
    return inventory.snapshot()


async def send_digest(to):
    await asyncio.sleep(0)
    return "sent to %s" % to


def purge_sessions():
    raise RuntimeError("session store unreachable")


def check(item):
    if item < 0:
        raise ValueError("negative item")
    return item * 2


def process_batch(batch):
    return [check(item) for item in batch]


async def poll_feed(page):
    await asyncio.sleep(0.05)  # (asyncio on Windows runs a timer up to 15.6 ms early)
    return page * 10


async def main():
    from apscheduler.schedulers.asyncio import AsyncIOScheduler
    scheduler = AsyncIOScheduler()
    soon = datetime.now() + timedelta(seconds=0.2)
    scheduler.add_job(sync_inventory, "date", run_date=soon, id="inventory")
    scheduler.add_job(send_digest, "date", run_date=soon, args=["ops@example.com"], id="digest")
    scheduler.add_job(purge_sessions, "date", run_date=soon, id="purge")
    scheduler.start()
    for batch in ([1, 2], [3, -1]):
        try:
            process_batch(batch)
        except ValueError:
            pass
    for page in (1, 2):
        await poll_feed(page)
    await asyncio.sleep(1)
    scheduler.shutdown()


asyncio.run(main())
