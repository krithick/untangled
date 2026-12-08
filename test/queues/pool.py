"""Work handed to process pools, with workers forked, forked by the forkserver (the default on Linux from Python 3.14)
and spawned (the default on Windows and macOS, where this file runs as __mp_main__ in the workers). Used by
test/queues.test.js:

  flowtrace.py --requests --runs DIR --entry pool:square --entry crunch pool.py fork forkserver spawn

crunch is an --entry function, so a recording like a request: what it hands to ProcessPoolExecutor (map, submit)
and multiprocessing's Pool (apply, map) is followed into the workers, each run a recording of its own continuing
crunch's trace. outside isn't: the square it submits is recorded in the worker as an --entry call of its own.
"""
import multiprocessing as mp
import sys
from concurrent.futures import ProcessPoolExecutor


def square(n):
    return n * n


def crunch(method):
    ctx = mp.get_context(method)
    with ProcessPoolExecutor(2, mp_context=ctx) as pool:
        mapped = sum(pool.map(square, [2, 3]))
        one = pool.submit(square, 4).result()
    with ctx.Pool(1) as p:
        applied = p.apply(square, (5,))
        starred = sum(p.map(square, [6, 7]))
    return mapped + one + applied + starred


def outside(method):
    with ProcessPoolExecutor(1, mp_context=mp.get_context(method)) as pool:
        return pool.submit(square, 8).result()


if __name__ == "__main__":
    for method in sys.argv[1:]:
        print(method, crunch(method), outside(method))
