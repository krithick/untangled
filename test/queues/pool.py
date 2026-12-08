"""--entry functions run in a process pool's worker processes: started by the forkserver (the default on Linux from
Python 3.14) and with spawn (the default on Windows and macOS), where this file runs as __mp_main__. Used by
test/queues.test.js:

  flowtrace.py --requests --runs DIR --entry pool:square --entry crunch pool.py forkserver spawn
"""
import multiprocessing as mp
import sys
from concurrent.futures import ProcessPoolExecutor


def square(n):
    return n * n


def crunch(method):
    with ProcessPoolExecutor(2, mp_context=mp.get_context(method)) as pool:
        return sum(pool.map(square, [2, 3]))


if __name__ == "__main__":
    for method in sys.argv[1:]:
        print(method, crunch(method))
