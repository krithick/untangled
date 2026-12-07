import asyncio
import redis
import fakeredis, fakeredis.aioredis

r = fakeredis.FakeRedis(host="cache")


class RateLimiter:
    def hit(self, user):
        key = f"rate:{user}"
        pipe = r.pipeline()
        pipe.incr(key)
        pipe.expire(key, 60)
        count, _ = pipe.execute()
        return count


class Sessions:
    def save(self, sid, user):
        r.set(f"session:{sid}", f"user={user}", ex=3600)
        return r.get(f"session:{sid}")


def tasks_cached(ws):
    hit = r.get(f"tasks:{ws}")
    if hit is None:
        r.set(f"tasks:{ws}", "[1, 2, 3]", ex=30)
    return r.hgetall(f"ws:{ws}")


async def count_async(ws):
    ar = fakeredis.aioredis.FakeRedis(host="cache")
    n = await ar.incr(f"views:{ws}")
    await ar.aclose()
    return n


def main():
    print(RateLimiter().hit("ana"), Sessions().save("abc123", "ana"), tasks_cached("ws1"))
    try:
        r.incr("tasks:ws1")
    except redis.ResponseError:
        pass
    print(asyncio.run(count_async("ws1")))


main()
