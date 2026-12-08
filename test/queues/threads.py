"""Work handed to thread pools from inside a request (here an --entry function, recorded like one): the pool's
own executor through loop.run_in_executor, the loop's default one, asyncio.to_thread, submit, and multiprocessing's
ThreadPool (apply, map). Each call in a
pool thread belongs to the request, under the call that handed it over. Used by test/queues.test.js:

  flowtrace.py --requests --runs DIR --entry handle threads.py
"""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from multiprocessing.pool import ThreadPool

pool = ThreadPoolExecutor(2)


def resize(n):
    return n * 2


def thumbnail(n):
    return resize(n) + 1


async def handle():
    loop = asyncio.get_running_loop()
    a = await loop.run_in_executor(pool, resize, 1)
    b = await loop.run_in_executor(None, resize, 2)
    c = await asyncio.to_thread(resize, 3)
    d = pool.submit(thumbnail, 4).result()
    with ThreadPool(1) as threads:
        e = threads.apply(resize, (5,))
        f = threads.map(resize, [6])[0]
    return [a, b, c, d, e, f]


def outside():
    return pool.submit(resize, 9).result()  # not in a request: not recorded


if __name__ == "__main__":
    print(asyncio.run(handle()), outside())
